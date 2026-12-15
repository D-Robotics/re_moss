import type { PresetDefinition, PresetId } from './types.js';

export const MODEL_PRESETS: readonly PresetDefinition[] = [
  {
    id: 'custom',
    label: '自定义网关 / 企业中转',
    defaultBaseUrl: '',
    defaultModel: '',
    defaultEnvVar: 'RE_MOSS_API_KEY',
    defaultProtocol: 'auto',
    requiresKey: true,
    hint: '阿里云专属 MaaS / LiteLLM / New-API / One-API 等任意兼容网关',
  },
  {
    id: 'dashscope',
    label: '阿里云百炼 (DashScope)',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen3-coder-plus',
    defaultEnvVar: 'DASHSCOPE_API_KEY',
    defaultProtocol: 'auto',
    requiresKey: true,
    hint: '兼容模式，自动识别协议',
  },
  {
    id: 'ark',
    label: '火山方舟 (Volcengine Ark)',
    defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-seed-1-6-250615',
    defaultEnvVar: 'ARK_API_KEY',
    defaultProtocol: 'auto',
    requiresKey: true,
    hint: '自动识别 /responses 或 /chat/completions',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek 官方',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    defaultEnvVar: 'DEEPSEEK_API_KEY',
    defaultProtocol: 'auto',
    requiresKey: true,
    hint: '自动启用本地协议转换代理',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter 聚合网关',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4',
    defaultEnvVar: 'OPENROUTER_API_KEY',
    defaultProtocol: 'auto',
    requiresKey: true,
    hint: '多厂商模型聚合接口',
  },
  {
    id: 'ollama',
    label: 'Ollama（本地模型）',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen3:32b',
    defaultEnvVar: 'OLLAMA_API_KEY',
    defaultProtocol: 'auto',
    requiresKey: false,
    hint: '免 API Key，本机离线推理',
  },
  {
    id: 'lmstudio',
    label: 'LM Studio（本地模型）',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: 'local-model',
    defaultEnvVar: 'LMSTUDIO_API_KEY',
    defaultProtocol: 'auto',
    requiresKey: false,
    hint: '免 API Key，本机兼容推理服务',
  },
  {
    id: 'openai',
    label: '通用云端接口 (api.openai.com)',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-5',
    defaultEnvVar: 'OPENAI_API_KEY',
    defaultProtocol: 'responses',
    requiresKey: true,
    hint: '原生 Responses 接口',
  },
];

export function getPreset(id: string): PresetDefinition | undefined {
  return MODEL_PRESETS.find((p) => p.id === id);
}

export function isPresetId(id: string): id is PresetId {
  return MODEL_PRESETS.some((p) => p.id === id);
}
