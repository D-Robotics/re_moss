import { resolveApiKey } from './secrets.js';
import type { ModelProfile, ResolvedProtocol } from './types.js';

export interface BtwRequest {
  profile: ModelProfile;
  question: string;
  recentContext?: string;
}

export interface BtwResponse {
  ok: boolean;
  answer: string;
  latencyMs: number;
  error?: string;
}

function buildAuthHeaders(profile: ModelProfile, apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(profile.httpHeaders ?? {}),
  };
  if (profile.envHttpHeaders) {
    for (const [hdr, envName] of Object.entries(profile.envHttpHeaders)) {
      const val = process.env[envName]?.trim();
      if (val) headers[hdr] = val;
    }
  }
  if (apiKey && profile.auth.mode !== 'none') {
    headers.authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

function extractResponsesText(json: Record<string, unknown>): string {
  if (typeof json.output_text === 'string' && json.output_text.trim()) {
    return json.output_text.trim();
  }
  const outputs = Array.isArray(json.output) ? json.output : [];
  const parts: string[] = [];
  for (const item of outputs) {
    const rec = item as { type?: string; content?: Array<{ type?: string; text?: string }> };
    if (Array.isArray(rec.content)) {
      for (const c of rec.content) {
        if (typeof c.text === 'string' && c.text) parts.push(c.text);
      }
    }
  }
  return parts.join('').trim();
}

function extractChatText(json: Record<string, unknown>): string {
  const choices = Array.isArray(json.choices) ? json.choices : [];
  const first = choices[0] as { message?: { content?: unknown } } | undefined;
  const content = first?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof (p as { text?: string }).text === 'string' ? (p as { text: string }).text : ''))
      .join('')
      .trim();
  }
  return '';
}

async function callResponsesBtw(
  profile: ModelProfile,
  headers: Record<string, string>,
  systemPrompt: string,
  userPrompt: string,
): Promise<{ status: number; text: string; err?: string }> {
  const res = await fetch(`${profile.baseUrl}/responses`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: profile.model,
      instructions: systemPrompt,
      input: userPrompt,
      max_output_tokens: 700,
      stream: false,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const raw = await res.text();
  if (!res.ok) {
    return { status: res.status, text: '', err: raw.slice(0, 200) };
  }
  try {
    const json = JSON.parse(raw) as Record<string, unknown>;
    return { status: res.status, text: extractResponsesText(json) };
  } catch {
    return { status: res.status, text: raw.trim() };
  }
}

async function callChatBtw(
  profile: ModelProfile,
  headers: Record<string, string>,
  systemPrompt: string,
  userPrompt: string,
): Promise<{ status: number; text: string; err?: string }> {
  const res = await fetch(`${profile.baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: profile.model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      max_tokens: 700,
      stream: false,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const raw = await res.text();
  if (!res.ok) {
    return { status: res.status, text: '', err: raw.slice(0, 200) };
  }
  try {
    const json = JSON.parse(raw) as Record<string, unknown>;
    return { status: res.status, text: extractChatText(json) };
  } catch {
    return { status: res.status, text: raw.trim() };
  }
}

/**
 * Lightweight, tool-free, zero-pollution side-question (`/btw`).
 * Runs independently of the main engine thread so it works both when idle
 * and concurrently while a long board/code task is executing.
 */
export async function askBtwSideQuestion(req: BtwRequest): Promise<BtwResponse> {
  const t0 = Date.now();
  const { apiKey } = resolveApiKey(req.profile.auth);
  if (req.profile.auth.mode !== 'none' && !apiKey) {
    return {
      ok: false,
      answer: '',
      latencyMs: Date.now() - t0,
      error: `当前模型 "${req.profile.name}" 缺少 API Key，请先运行 /key。`,
    };
  }

  const headers = buildAuthHeaders(req.profile, apiKey);
  const systemPrompt =
    '你是 Moss 的旁路快答助手 (/btw)。请用简洁、直接的中文回答用户的顺带提问（通常 1~6 行），不要调用工具，也不要假装执行了命令。';
  const userPrompt = req.recentContext
    ? `[主对话最近 1 轮参考摘要（仅供参考，不要修改主任务）]\n${req.recentContext}\n\n[用户旁路提问]\n${req.question}`
    : req.question;

  const preferred: ResolvedProtocol | 'auto' =
    req.profile.resolvedProtocol ?? req.profile.protocol ?? 'auto';

  try {
    if (preferred === 'chat_completions') {
      const r = await callChatBtw(req.profile, headers, systemPrompt, userPrompt);
      if (r.status >= 200 && r.status < 300 && r.text) {
        return { ok: true, answer: r.text, latencyMs: Date.now() - t0 };
      }
      return {
        ok: false,
        answer: '',
        latencyMs: Date.now() - t0,
        error: `HTTP ${r.status}: ${r.err || 'empty response'}`,
      };
    }

    const r1 = await callResponsesBtw(req.profile, headers, systemPrompt, userPrompt);
    if (r1.status >= 200 && r1.status < 300 && r1.text) {
      return { ok: true, answer: r1.text, latencyMs: Date.now() - t0 };
    }

    // Fallback to /chat/completions if /responses is unsupported (404/405/501)
    if (preferred !== 'responses' || r1.status === 404 || r1.status === 405 || r1.status === 501) {
      const r2 = await callChatBtw(req.profile, headers, systemPrompt, userPrompt);
      if (r2.status >= 200 && r2.status < 300 && r2.text) {
        return { ok: true, answer: r2.text, latencyMs: Date.now() - t0 };
      }
      return {
        ok: false,
        answer: '',
        latencyMs: Date.now() - t0,
        error: `HTTP ${r2.status}: ${r2.err || 'empty response'}`,
      };
    }

    return {
      ok: false,
      answer: '',
      latencyMs: Date.now() - t0,
      error: `HTTP ${r1.status}: ${r1.err || 'empty response'}`,
    };
  } catch (err) {
    return {
      ok: false,
      answer: '',
      latencyMs: Date.now() - t0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
