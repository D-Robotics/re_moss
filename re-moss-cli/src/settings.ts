import fs from 'node:fs';
import path from 'node:path';
import { ensureReMossHome, getReMossHome } from './secrets.js';

export type PermissionMode = 'turbo' | 'auto' | 'review';
export type ToolDisplayMode = 'compact' | 'verbose';

export interface MossSettings {
  permissionMode: PermissionMode;
  toolDisplay?: ToolDisplayMode;
}

export function getSettingsPath(): string {
  return path.join(getReMossHome(), 'settings.json');
}

export function loadMossSettings(): MossSettings {
  const filePath = getSettingsPath();
  if (!fs.existsSync(filePath)) {
    return { permissionMode: 'turbo', toolDisplay: 'compact' };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<MossSettings>;
    const mode =
      parsed.permissionMode === 'turbo' ||
      parsed.permissionMode === 'auto' ||
      parsed.permissionMode === 'review'
        ? parsed.permissionMode
        : 'turbo';
    const toolDisplay: ToolDisplayMode =
      parsed.toolDisplay === 'verbose' ? 'verbose' : 'compact';
    return { permissionMode: mode, toolDisplay };
  } catch {
    // Ignore malformed file and fall back to default
  }
  return { permissionMode: 'turbo', toolDisplay: 'compact' };
}

export function saveMossSettings(partial: Partial<MossSettings>): void {
  ensureReMossHome();
  const current = loadMossSettings();
  const merged: MossSettings = {
    permissionMode: partial.permissionMode ?? current.permissionMode,
    toolDisplay: partial.toolDisplay ?? current.toolDisplay ?? 'compact',
  };
  fs.writeFileSync(getSettingsPath(), JSON.stringify(merged, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
}

export function formatPermissionMode(mode: PermissionMode): string {
  if (mode === 'turbo') return 'Turbo (全自动无打断)';
  if (mode === 'auto') return 'Auto (变更首问后自动)';
  return 'Review (每步确认)';
}
