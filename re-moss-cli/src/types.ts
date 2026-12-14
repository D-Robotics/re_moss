export type PresetId =
  | 'openai'
  | 'ark'
  | 'dashscope'
  | 'deepseek'
  | 'openrouter'
  | 'ollama'
  | 'lmstudio'
  | 'custom';

export type ProtocolPreference = 'auto' | 'responses' | 'chat_completions';
export type ResolvedProtocol = 'responses' | 'chat_completions';
export type ReasoningEffort = 'low' | 'medium' | 'high';

export type AuthReference =
  | { mode: 'env'; envVar: string }
  | { mode: 'secret_store'; secretKey: string }
  | { mode: 'none' };

export interface ModelProfile {
  name: string;
  preset: PresetId;
  baseUrl: string;
  model: string;
  protocol: ProtocolPreference;
  resolvedProtocol?: ResolvedProtocol;
  auth: AuthReference;
  reasoningEffort?: ReasoningEffort;
  temperature?: number;
  maxOutputTokens?: number;
  contextWindow?: number;
  httpHeaders?: Record<string, string>;
  envHttpHeaders?: Record<string, string>;
  requestMaxRetries?: number;
  streamIdleTimeoutMs?: number;
  updatedAt: string;
}

export interface ModelsStore {
  version: 1;
  defaultProfile?: string;
  profiles: ModelProfile[];
}

export interface PresetDefinition {
  id: PresetId;
  label: string;
  defaultBaseUrl: string;
  defaultModel: string;
  defaultEnvVar: string;
  defaultProtocol: ProtocolPreference;
  requiresKey: boolean;
  hint: string;
}

export interface ProbeResult {
  ok: boolean;
  resolvedProtocol?: ResolvedProtocol;
  toolCallingSupported?: boolean;
  statusCode?: number;
  latencyMs: number;
  message: string;
  warnings: string[];
}
