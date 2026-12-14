import type { ModelProfile, ProbeResult } from './types.js';

function buildHeaders(
  profile: Pick<ModelProfile, 'httpHeaders' | 'envHttpHeaders'>,
  apiKey?: string,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  if (profile.httpHeaders) {
    for (const [k, v] of Object.entries(profile.httpHeaders)) {
      headers[k] = v;
    }
  }
  if (profile.envHttpHeaders) {
    for (const [k, envName] of Object.entries(profile.envHttpHeaders)) {
      const val = env[envName]?.trim();
      if (val) headers[k] = val;
    }
  }
  return headers;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 15_000,
): Promise<{ status: number; text: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    const text = await res.text();
    return { status: res.status, text };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchAvailableModels(
  baseUrl: string,
  apiKey?: string,
  extraHeaders?: Pick<ModelProfile, 'httpHeaders' | 'envHttpHeaders'>,
): Promise<string[]> {
  try {
    const headers = buildHeaders(extraHeaders ?? {}, apiKey);
    delete headers['content-type'];
    const { status, text } = await fetchWithTimeout(
      `${baseUrl.replace(/\/+$/, '')}/models`,
      { method: 'GET', headers },
      6_000,
    );
    if (status < 200 || status >= 300) return [];
    const parsed = JSON.parse(text) as { data?: Array<{ id?: string }> };
    if (!Array.isArray(parsed.data)) return [];
    return parsed.data
      .map((m) => m.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
      .slice(0, 50);
  } catch {
    return [];
  }
}

function summarizeApiError(status: number, body: string): string {
  let detail = body.trim().slice(0, 220);
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string; code?: string } | string };
    if (typeof parsed.error === 'string') detail = parsed.error;
    else if (parsed.error?.message) detail = parsed.error.message;
  } catch {
    // Keep raw text snippet
  }
  if (status === 401 || status === 403) {
    return `Authentication failed (HTTP ${status}): check your API key or headers. Detail: ${detail}`;
  }
  if (status === 404) {
    return `Endpoint or model not found (HTTP 404): verify base_url and model ID. Detail: ${detail}`;
  }
  return `HTTP ${status}: ${detail}`;
}

function isProtocolUnsupported(status: number, body: string): boolean {
  if (status === 404 || status === 405 || status === 501) return true;
  if (status === 400 && /responses.*not supported|unknown path|invalid url/i.test(body)) {
    return true;
  }
  return false;
}

export async function probeModelProfile(
  profile: ModelProfile,
  apiKey?: string,
): Promise<ProbeResult> {
  const started = Date.now();
  const baseUrl = profile.baseUrl.replace(/\/+$/, '');
  const headers = buildHeaders(profile, apiKey);
  const warnings: string[] = [];

  const sampleToolSchema = {
    type: 'object',
    properties: {
      host: { type: 'string', description: 'Target host' },
    },
    required: ['host'],
  };

  // 1. Try OpenAI Responses API first unless explicitly locked to chat_completions
  if (profile.protocol === 'auto' || profile.protocol === 'responses') {
    try {
      const payload: Record<string, unknown> = {
        model: profile.model,
        input: 'Reply with OK only.',
        max_output_tokens: 16,
        stream: false,
        tools: [
          {
            type: 'function',
            name: 'ping_board',
            description: 'Connectivity check tool (do not call).',
            parameters: sampleToolSchema,
          },
        ],
      };
      if (typeof profile.temperature === 'number') payload.temperature = profile.temperature;

      const { status, text } = await fetchWithTimeout(`${baseUrl}/responses`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });

      if (status >= 200 && status < 300) {
        return {
          ok: true,
          resolvedProtocol: 'responses',
          toolCallingSupported: true,
          statusCode: status,
          latencyMs: Date.now() - started,
          message: 'Native OpenAI Responses API (/responses) + tool calling verified.',
          warnings,
        };
      }

      if (status === 401 || status === 403) {
        return {
          ok: false,
          statusCode: status,
          latencyMs: Date.now() - started,
          message: summarizeApiError(status, text),
          warnings,
        };
      }

      if (profile.protocol === 'responses') {
        return {
          ok: false,
          statusCode: status,
          latencyMs: Date.now() - started,
          message: `Responses API probe failed: ${summarizeApiError(status, text)}`,
          warnings,
        };
      }

      if (!isProtocolUnsupported(status, text)) {
        warnings.push(`/responses returned HTTP ${status}; falling back to /chat/completions probe.`);
      }
    } catch (err) {
      if (profile.protocol === 'responses') {
        return {
          ok: false,
          latencyMs: Date.now() - started,
          message: `Network error calling ${baseUrl}/responses: ${err instanceof Error ? err.message : String(err)}`,
          warnings,
        };
      }
      warnings.push(
        `/responses probe errored (${err instanceof Error ? err.message : String(err)}); trying /chat/completions.`,
      );
    }
  }

  // 2. Try Chat Completions API (with tool calling check)
  try {
    const chatPayload: Record<string, unknown> = {
      model: profile.model,
      messages: [{ role: 'user', content: 'Reply with OK only.' }],
      max_tokens: 16,
      stream: false,
      tools: [
        {
          type: 'function',
          function: {
            name: 'ping_board',
            description: 'Connectivity check tool (do not call).',
            parameters: sampleToolSchema,
          },
        },
      ],
    };
    if (typeof profile.temperature === 'number') chatPayload.temperature = profile.temperature;

    const { status, text } = await fetchWithTimeout(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(chatPayload),
    });

    if (status >= 200 && status < 300) {
      return {
        ok: true,
        resolvedProtocol: 'chat_completions',
        toolCallingSupported: true,
        statusCode: status,
        latencyMs: Date.now() - started,
        message:
          'Chat Completions API (/chat/completions) + tool calling verified (will run via built-in local Responses<->Chat proxy).',
        warnings,
      };
    }

    // Check if endpoint works for chat but rejected `tools`
    if (status === 400 && /tool|function/i.test(text)) {
      const noToolsPayload = { ...chatPayload };
      delete noToolsPayload.tools;
      const retry = await fetchWithTimeout(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(noToolsPayload),
      });
      if (retry.status >= 200 && retry.status < 300) {
        warnings.push(
          'Model/gateway rejected `tools` parameter: plain chat works, but MCP board tools (rdk-device/rdk-docs) will NOT work reliably with this model.',
        );
        return {
          ok: true,
          resolvedProtocol: 'chat_completions',
          toolCallingSupported: false,
          statusCode: retry.status,
          latencyMs: Date.now() - started,
          message: 'Chat Completions reachable, but tool calling was rejected.',
          warnings,
        };
      }
    }

    return {
      ok: false,
      statusCode: status,
      latencyMs: Date.now() - started,
      message: summarizeApiError(status, text),
      warnings,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      message: `Network error calling ${baseUrl}/chat/completions: ${err instanceof Error ? err.message : String(err)}`,
      warnings,
    };
  }
}
