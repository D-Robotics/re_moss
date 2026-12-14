import type { PresetDefinition, PresetId } from './types.js';

export const MODEL_PRESETS: readonly PresetDefinition[] = [
  {
    id: 'openai',
    label: 'OpenAI API',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-5',
    defaultEnvVar: 'OPENAI_API_KEY',
    defaultProtocol: 'responses',
    requiresKey: true,
    hint: 'Native OpenAI Responses API',
  },
  {
    id: 'ark',
    label: 'Volcengine Ark (火山方舟)',
    defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-seed-1-6-250615',
    defaultEnvVar: 'ARK_API_KEY',
    defaultProtocol: 'auto',
    requiresKey: true,
    hint: 'Auto-detects /responses or /chat/completions',
  },
  {
    id: 'dashscope',
    label: 'Alibaba DashScope (阿里云百炼)',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen3-coder-plus',
    defaultEnvVar: 'DASHSCOPE_API_KEY',
    defaultProtocol: 'auto',
    requiresKey: true,
    hint: 'Compatible mode; auto-detects protocol',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    defaultEnvVar: 'DEEPSEEK_API_KEY',
    defaultProtocol: 'auto',
    requiresKey: true,
    hint: 'Uses transparent local Responses<->Chat proxy when needed',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-5',
    defaultEnvVar: 'OPENROUTER_API_KEY',
    defaultProtocol: 'auto',
    requiresKey: true,
    hint: 'Multi-vendor gateway',
  },
  {
    id: 'ollama',
    label: 'Ollama (Local)',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen3:32b',
    defaultEnvVar: 'OLLAMA_API_KEY',
    defaultProtocol: 'auto',
    requiresKey: false,
    hint: 'Local offline inference server',
  },
  {
    id: 'lmstudio',
    label: 'LM Studio (Local)',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: 'local-model',
    defaultEnvVar: 'LMSTUDIO_API_KEY',
    defaultProtocol: 'auto',
    requiresKey: false,
    hint: 'Local OpenAI-compatible server',
  },
  {
    id: 'custom',
    label: 'Custom OpenAI-Compatible Gateway (自定义网关)',
    defaultBaseUrl: 'https://your-gateway.example.com/v1',
    defaultModel: '',
    defaultEnvVar: 'RE_MOSS_API_KEY',
    defaultProtocol: 'auto',
    requiresKey: true,
    hint: 'Any corporate gateway, LiteLLM, New-API, or One-API endpoint',
  },
];

export function getPreset(id: string): PresetDefinition | undefined {
  return MODEL_PRESETS.find((p) => p.id === id);
}

export function isPresetId(id: string): id is PresetId {
  return MODEL_PRESETS.some((p) => p.id === id);
}
