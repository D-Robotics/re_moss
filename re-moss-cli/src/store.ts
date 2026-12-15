import fs from 'node:fs';
import path from 'node:path';
import { deleteSecret, ensureReMossHome, getReMossHome } from './secrets.js';
import type { ModelProfile, ModelsStore, ProtocolPreference, ReasoningEffort } from './types.js';

export function getModelsStorePath(): string {
  return path.join(getReMossHome(), 'models.json');
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new Error(`Invalid base_url (must start with http:// or https://): ${raw}`);
  }
  return trimmed;
}

export function validateProfileName(name: string): string {
  const cleaned = name.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/.test(cleaned)) {
    throw new Error(
      `Invalid profile name "${name}". Use 1-48 chars matching ^[a-zA-Z0-9][a-zA-Z0-9._-]*$.`,
    );
  }
  return cleaned;
}

export function loadModelsStore(): ModelsStore {
  const filePath = getModelsStorePath();
  if (!fs.existsSync(filePath)) {
    return { version: 1, profiles: [] };
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<ModelsStore>;
  return {
    version: 1,
    defaultProfile: typeof parsed.defaultProfile === 'string' ? parsed.defaultProfile : undefined,
    profiles: Array.isArray(parsed.profiles) ? parsed.profiles : [],
  };
}

export function saveModelsStore(store: ModelsStore): void {
  ensureReMossHome();
  const filePath = getModelsStorePath();
  // Defensive sanity check: models.json must never store raw apiKey fields
  const sanitized: ModelsStore = {
    version: 1,
    ...(store.defaultProfile ? { defaultProfile: store.defaultProfile } : {}),
    profiles: store.profiles.map((p) => {
      const copy = { ...p } as Record<string, unknown>;
      delete copy.apiKey;
      delete copy.api_key;
      return copy as unknown as ModelProfile;
    }),
  };
  fs.writeFileSync(filePath, JSON.stringify(sanitized, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
}

export function upsertModelProfile(profile: ModelProfile, makeDefault = false): ModelsStore {
  validateProfileName(profile.name);
  const store = loadModelsStore();
  const idx = store.profiles.findIndex((p) => p.name === profile.name);
  if (idx >= 0) {
    store.profiles[idx] = profile;
  } else {
    store.profiles.push(profile);
  }
  if (makeDefault || !store.defaultProfile || store.profiles.length === 1) {
    store.defaultProfile = profile.name;
  }
  saveModelsStore(store);
  return store;
}

export function setDefaultProfile(name: string): ModelsStore {
  const store = loadModelsStore();
  if (!store.profiles.some((p) => p.name === name)) {
    throw new Error(`Model profile "${name}" not found.`);
  }
  store.defaultProfile = name;
  saveModelsStore(store);
  return store;
}

export function removeModelProfile(name: string, removeStoredSecret = true): ModelsStore {
  const store = loadModelsStore();
  const target = store.profiles.find((p) => p.name === name);
  if (!target) {
    throw new Error(`Model profile "${name}" not found.`);
  }
  store.profiles = store.profiles.filter((p) => p.name !== name);
  if (store.defaultProfile === name) {
    store.defaultProfile = store.profiles[0]?.name;
  }
  saveModelsStore(store);
  if (removeStoredSecret && target.auth.mode === 'secret_store') {
    deleteSecret(target.auth.secretKey);
  }
  return store;
}

export interface ResolveProfileOptions {
  profileName?: string;
  modelOverride?: string;
  baseUrlOverride?: string;
  protocolOverride?: ProtocolPreference;
  reasoningOverride?: ReasoningEffort;
  env?: NodeJS.ProcessEnv;
}

export function resolveActiveProfile(opts: ResolveProfileOptions = {}): ModelProfile | null {
  const env = opts.env ?? process.env;
  const store = loadModelsStore();
  const wantedName = opts.profileName?.trim() || env.RE_MOSS_PROFILE?.trim() || store.defaultProfile;

  let base: ModelProfile | undefined;
  if (wantedName) {
    base = store.profiles.find((p) => p.name === wantedName);
    if (!base && (opts.profileName || env.RE_MOSS_PROFILE)) {
      throw new Error(
        `Model profile "${wantedName}" not found. Run "re-moss model list" to see configured profiles.`,
      );
    }
  } else {
    base = store.profiles[0];
  }

  const envBaseUrl = opts.baseUrlOverride?.trim() || env.RE_MOSS_BASE_URL?.trim();
  const envModel = opts.modelOverride?.trim() || env.RE_MOSS_MODEL?.trim();
  const envProtocol = (opts.protocolOverride || env.RE_MOSS_PROTOCOL?.trim()) as
    | ProtocolPreference
    | undefined;
  const envReasoning = (opts.reasoningOverride || env.RE_MOSS_REASONING_EFFORT?.trim()) as
    | ReasoningEffort
    | undefined;

  if (!base) {
    if (envBaseUrl && envModel) {
      return {
        name: 'env-override',
        preset: 'custom',
        baseUrl: normalizeBaseUrl(envBaseUrl),
        model: envModel,
        protocol: envProtocol || 'auto',
        auth: env.RE_MOSS_API_KEY
          ? { mode: 'env', envVar: 'RE_MOSS_API_KEY' }
          : { mode: 'none' },
        ...(envReasoning ? { reasoningEffort: envReasoning } : {}),
        updatedAt: new Date().toISOString(),
      };
    }
    return null;
  }

  return {
    ...base,
    ...(envBaseUrl ? { baseUrl: normalizeBaseUrl(envBaseUrl) } : {}),
    ...(envModel ? { model: envModel } : {}),
    ...(envProtocol ? { protocol: envProtocol } : {}),
    ...(envReasoning ? { reasoningEffort: envReasoning } : {}),
  };
}
