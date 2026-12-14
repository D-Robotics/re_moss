import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ModelProfile } from './types.js';

export interface RunningResponsesProxy {
  baseUrl: string;
  localAuthToken: string;
  port: number;
  close: () => Promise<void>;
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const p = part as Record<string, unknown>;
    if (typeof p.text === 'string') parts.push(p.text);
    else if (typeof p.content === 'string') parts.push(p.content);
  }
  return parts.join('\n');
}

export type NamespaceReverseMap = Map<string, { namespace: string; name: string }>;

export function translateResponsesRequestToChat(
  body: Record<string, unknown>,
  profile: ModelProfile,
): { chatReq: Record<string, unknown>; namespaceMap: NamespaceReverseMap } {
  const messages: ChatMessage[] = [];
  const namespaceMap: NamespaceReverseMap = new Map();

  if (typeof body.instructions === 'string' && body.instructions.trim()) {
    messages.push({ role: 'system', content: body.instructions });
  }

  const input = body.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    let pendingToolCalls: NonNullable<ChatMessage['tool_calls']> = [];
    const flushToolCalls = () => {
      if (pendingToolCalls.length > 0) {
        messages.push({ role: 'assistant', content: null, tool_calls: pendingToolCalls });
        pendingToolCalls = [];
      }
    };

    for (const rawItem of input) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const item = rawItem as Record<string, unknown>;
      const itemType = item.type as string | undefined;

      if (itemType === 'function_call') {
        const callId = String(item.call_id || item.id || `call_${crypto.randomBytes(6).toString('hex')}`);
        const rawName = String(item.name || '');
        const ns = typeof item.namespace === 'string' && item.namespace ? item.namespace : '';
        const name = ns ? `${ns}__${rawName}` : rawName;
        const args =
          typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {});
        pendingToolCalls.push({
          id: callId,
          type: 'function',
          function: { name, arguments: args },
        });
        continue;
      }

      flushToolCalls();

      if (itemType === 'function_call_output') {
        const callId = String(item.call_id || '');
        const output =
          typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '');
        messages.push({ role: 'tool', tool_call_id: callId, content: output });
        continue;
      }

      if (itemType === 'message' || typeof item.role === 'string') {
        const rawRole = String(item.role || 'user');
        const role: ChatMessage['role'] =
          rawRole === 'developer' || rawRole === 'system'
            ? 'system'
            : rawRole === 'assistant'
              ? 'assistant'
              : 'user';
        const text = extractTextContent(item.content);
        if (text.length > 0) {
          messages.push({ role, content: text });
        }
      }
    }
    flushToolCalls();
  }

  const chatReq: Record<string, unknown> = {
    model: typeof body.model === 'string' && body.model ? body.model : profile.model,
    messages,
    stream: Boolean(body.stream),
  };

  if (chatReq.stream) {
    chatReq.stream_options = { include_usage: true };
  }

  const temperature =
    typeof body.temperature === 'number' ? body.temperature : profile.temperature;
  if (typeof temperature === 'number') {
    chatReq.temperature = temperature;
  }

  const maxTokens =
    typeof body.max_output_tokens === 'number'
      ? body.max_output_tokens
      : profile.maxOutputTokens;
  if (typeof maxTokens === 'number') {
    chatReq.max_tokens = maxTokens;
  }

  if (Array.isArray(body.tools)) {
    const fnTools: Array<Record<string, unknown>> = [];
    for (const rawTool of body.tools) {
      if (!rawTool || typeof rawTool !== 'object') continue;
      const t = rawTool as Record<string, unknown>;
      if (t.type === 'function') {
        fnTools.push({
          type: 'function',
          function: {
            name: String(t.name || ''),
            ...(typeof t.description === 'string' ? { description: t.description } : {}),
            parameters: t.parameters ?? { type: 'object', properties: {} },
          },
        });
      } else if (t.type === 'namespace' && typeof t.name === 'string' && Array.isArray(t.tools)) {
        const nsName = t.name;
        for (const rawSub of t.tools) {
          if (!rawSub || typeof rawSub !== 'object') continue;
          const sub = rawSub as Record<string, unknown>;
          if (sub.type !== 'function' || typeof sub.name !== 'string') continue;
          const flatName = `${nsName}__${sub.name}`;
          namespaceMap.set(flatName, { namespace: nsName, name: sub.name });
          fnTools.push({
            type: 'function',
            function: {
              name: flatName,
              ...(typeof sub.description === 'string' ? { description: sub.description } : {}),
              parameters: sub.parameters ?? { type: 'object', properties: {} },
            },
          });
        }
      }
    }
    if (fnTools.length > 0) {
      chatReq.tools = fnTools;
    }
  }

  if (body.tool_choice !== undefined) {
    if (typeof body.tool_choice === 'string') {
      chatReq.tool_choice = body.tool_choice;
    } else if (body.tool_choice && typeof body.tool_choice === 'object') {
      const tc = body.tool_choice as Record<string, unknown>;
      if (tc.type === 'function' && typeof tc.name === 'string') {
        chatReq.tool_choice = { type: 'function', function: { name: tc.name } };
      }
    }
  }

  return { chatReq, namespaceMap };
}

function unflattenToolName(
  flatName: string,
  namespaceMap: NamespaceReverseMap,
): { name: string; namespace?: string } {
  const hit = namespaceMap.get(flatName);
  if (hit) return { name: hit.name, namespace: hit.namespace };
  return { name: flatName };
}

function writeSse(res: http.ServerResponse, eventName: string, payload: Record<string, unknown>) {
  res.write(`event: ${eventName}\ndata: ${JSON.stringify({ type: eventName, ...payload })}\n\n`);
}

function buildUsage(rawUsage: unknown) {
  const u = (rawUsage && typeof rawUsage === 'object' ? rawUsage : {}) as Record<string, unknown>;
  const inputTokens = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
  const outputTokens = Number(u.completion_tokens ?? u.output_tokens ?? 0);
  const totalTokens = Number(u.total_tokens ?? inputTokens + outputTokens);
  return {
    input_tokens: inputTokens,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: outputTokens,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: totalTokens,
  };
}

function translateChatJsonToResponses(
  chatJson: Record<string, unknown>,
  model: string,
  namespaceMap: NamespaceReverseMap,
) {
  const responseId = `resp_${crypto.randomBytes(10).toString('hex')}`;
  const choices = Array.isArray(chatJson.choices) ? chatJson.choices : [];
  const first = (choices[0] ?? {}) as Record<string, unknown>;
  const message = (first.message ?? {}) as Record<string, unknown>;
  const output: Array<Record<string, unknown>> = [];

  if (typeof message.content === 'string' && message.content.length > 0) {
    output.push({
      id: `msg_${crypto.randomBytes(8).toString('hex')}`,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: message.content, annotations: [] }],
    });
  }

  if (Array.isArray(message.tool_calls)) {
    for (const rawTc of message.tool_calls) {
      const tc = rawTc as Record<string, unknown>;
      const fn = (tc.function ?? {}) as Record<string, unknown>;
      const callId = String(tc.id || `call_${crypto.randomBytes(6).toString('hex')}`);
      const resolved = unflattenToolName(String(fn.name || ''), namespaceMap);
      output.push({
        id: `fc_${crypto.randomBytes(8).toString('hex')}`,
        type: 'function_call',
        status: 'completed',
        call_id: callId,
        name: resolved.name,
        ...(resolved.namespace ? { namespace: resolved.namespace } : {}),
        arguments:
          typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
      });
    }
  }

  return {
    id: responseId,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    model: String(chatJson.model || model),
    output,
    usage: buildUsage(chatJson.usage),
  };
}

async function streamChatSseToResponses(
  upstreamRes: Response,
  clientRes: http.ServerResponse,
  model: string,
  namespaceMap: NamespaceReverseMap,
) {
  const responseId = `resp_${crypto.randomBytes(10).toString('hex')}`;
  const createdAt = Math.floor(Date.now() / 1000);
  let seq = 0;
  const nextSeq = () => seq++;

  clientRes.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  });

  const baseResp = {
    id: responseId,
    object: 'response',
    created_at: createdAt,
    status: 'in_progress',
    model,
    output: [],
  };
  writeSse(clientRes, 'response.created', { sequence_number: nextSeq(), response: baseResp });
  writeSse(clientRes, 'response.in_progress', { sequence_number: nextSeq(), response: baseResp });

  let nextOutputIndex = 0;
  let messageOpen = false;
  let messageItemId = '';
  let messageOutputIndex = -1;
  let accumulatedText = '';

  const toolCalls = new Map<
    number,
    { itemId: string; outputIndex: number; callId: string; name: string; args: string }
  >();
  let usageObj: unknown = null;
  let resolvedModel = model;

  const reader = upstreamRes.body?.getReader();
  const decoder = new TextDecoder();
  let sseBuf = '';

  const processChunkData = (dataStr: string) => {
    if (!dataStr || dataStr === '[DONE]') return;
    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(dataStr) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof chunk.model === 'string' && chunk.model) resolvedModel = chunk.model;
    if (chunk.usage) usageObj = chunk.usage;

    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    const choice = choices[0] as Record<string, unknown> | undefined;
    const delta = (choice?.delta ?? {}) as Record<string, unknown>;

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      if (!messageOpen) {
        messageOpen = true;
        messageItemId = `msg_${crypto.randomBytes(8).toString('hex')}`;
        messageOutputIndex = nextOutputIndex++;
        writeSse(clientRes, 'response.output_item.added', {
          sequence_number: nextSeq(),
          output_index: messageOutputIndex,
          item: {
            id: messageItemId,
            type: 'message',
            status: 'in_progress',
            role: 'assistant',
            content: [],
          },
        });
        writeSse(clientRes, 'response.content_part.added', {
          sequence_number: nextSeq(),
          item_id: messageItemId,
          output_index: messageOutputIndex,
          content_index: 0,
          part: { type: 'output_text', text: '', annotations: [] },
        });
      }
      accumulatedText += delta.content;
      writeSse(clientRes, 'response.output_text.delta', {
        sequence_number: nextSeq(),
        item_id: messageItemId,
        output_index: messageOutputIndex,
        content_index: 0,
        delta: delta.content,
      });
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const rawTc of delta.tool_calls) {
        const tc = rawTc as Record<string, unknown>;
        const idx = typeof tc.index === 'number' ? tc.index : 0;
        const fn = (tc.function ?? {}) as Record<string, unknown>;
        let state = toolCalls.get(idx);
        if (!state) {
          state = {
            itemId: `fc_${crypto.randomBytes(8).toString('hex')}`,
            outputIndex: nextOutputIndex++,
            callId: String(tc.id || `call_${crypto.randomBytes(6).toString('hex')}`),
            name: String(fn.name || ''),
            args: '',
          };
          toolCalls.set(idx, state);
          const resolved = unflattenToolName(state.name, namespaceMap);
          writeSse(clientRes, 'response.output_item.added', {
            sequence_number: nextSeq(),
            output_index: state.outputIndex,
            item: {
              id: state.itemId,
              type: 'function_call',
              status: 'in_progress',
              call_id: state.callId,
              name: resolved.name,
              ...(resolved.namespace ? { namespace: resolved.namespace } : {}),
              arguments: '',
            },
          });
        } else {
          if (typeof tc.id === 'string' && tc.id) state.callId = tc.id;
          if (typeof fn.name === 'string' && fn.name) state.name += fn.name;
        }

        if (typeof fn.arguments === 'string' && fn.arguments.length > 0) {
          state.args += fn.arguments;
          writeSse(clientRes, 'response.function_call_arguments.delta', {
            sequence_number: nextSeq(),
            item_id: state.itemId,
            output_index: state.outputIndex,
            delta: fn.arguments,
          });
        }
      }
    }
  };

  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
      const lines = sseBuf.split('\n');
      sseBuf = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (line.startsWith('data:')) {
          processChunkData(line.slice(5).trim());
        }
      }
    }
    if (sseBuf.trim().startsWith('data:')) {
      processChunkData(sseBuf.trim().slice(5).trim());
    }
  }

  const finalOutput: Array<{ idx: number; item: Record<string, unknown> }> = [];

  if (messageOpen) {
    const donePart = { type: 'output_text', text: accumulatedText, annotations: [] };
    writeSse(clientRes, 'response.output_text.done', {
      sequence_number: nextSeq(),
      item_id: messageItemId,
      output_index: messageOutputIndex,
      content_index: 0,
      text: accumulatedText,
    });
    writeSse(clientRes, 'response.content_part.done', {
      sequence_number: nextSeq(),
      item_id: messageItemId,
      output_index: messageOutputIndex,
      content_index: 0,
      part: donePart,
    });
    const doneMsg = {
      id: messageItemId,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [donePart],
    };
    writeSse(clientRes, 'response.output_item.done', {
      sequence_number: nextSeq(),
      output_index: messageOutputIndex,
      item: doneMsg,
    });
    finalOutput.push({ idx: messageOutputIndex, item: doneMsg });
  }

  for (const state of [...toolCalls.values()].sort((a, b) => a.outputIndex - b.outputIndex)) {
    const resolved = unflattenToolName(state.name, namespaceMap);
    writeSse(clientRes, 'response.function_call_arguments.done', {
      sequence_number: nextSeq(),
      item_id: state.itemId,
      output_index: state.outputIndex,
      arguments: state.args,
    });
    const doneFc = {
      id: state.itemId,
      type: 'function_call',
      status: 'completed',
      call_id: state.callId,
      name: resolved.name,
      ...(resolved.namespace ? { namespace: resolved.namespace } : {}),
      arguments: state.args,
    };
    writeSse(clientRes, 'response.output_item.done', {
      sequence_number: nextSeq(),
      output_index: state.outputIndex,
      item: doneFc,
    });
    finalOutput.push({ idx: state.outputIndex, item: doneFc });
  }

  finalOutput.sort((a, b) => a.idx - b.idx);
  writeSse(clientRes, 'response.completed', {
    sequence_number: nextSeq(),
    response: {
      id: responseId,
      object: 'response',
      created_at: createdAt,
      status: 'completed',
      model: resolvedModel,
      output: finalOutput.map((x) => x.item),
      usage: buildUsage(usageObj),
    },
  });
  clientRes.end();
}

export async function startResponsesToChatProxy(
  profile: ModelProfile,
  upstreamApiKey?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RunningResponsesProxy> {
  const localAuthToken = `remoss_proxy_${crypto.randomBytes(16).toString('hex')}`;
  const upstreamUrl = `${profile.baseUrl.replace(/\/+$/, '')}/chat/completions`;

  const server = http.createServer(async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      if (authHeader !== `Bearer ${localAuthToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unauthorized local proxy request' } }));
        return;
      }

      const pathname = (req.url || '/').split('?')[0];
      if (req.method !== 'POST' || !pathname.endsWith('/responses')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Unsupported route: ${req.method} ${pathname}` } }));
        return;
      }

      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      const parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const { chatReq, namespaceMap } = translateResponsesRequestToChat(parsedBody, profile);

      const upstreamHeaders: Record<string, string> = {
        'content-type': 'application/json',
      };
      if (upstreamApiKey) {
        upstreamHeaders.authorization = `Bearer ${upstreamApiKey}`;
      }
      if (profile.httpHeaders) {
        for (const [k, v] of Object.entries(profile.httpHeaders)) upstreamHeaders[k] = v;
      }
      if (profile.envHttpHeaders) {
        for (const [k, envName] of Object.entries(profile.envHttpHeaders)) {
          const val = env[envName]?.trim();
          if (val) upstreamHeaders[k] = val;
        }
      }

      const upstreamRes = await fetch(upstreamUrl, {
        method: 'POST',
        headers: upstreamHeaders,
        body: JSON.stringify(chatReq),
      });

      if (!upstreamRes.ok) {
        const errText = await upstreamRes.text();
        res.writeHead(upstreamRes.status, { 'content-type': 'application/json' });
        res.end(errText || JSON.stringify({ error: { message: `Upstream HTTP ${upstreamRes.status}` } }));
        return;
      }

      if (chatReq.stream) {
        await streamChatSseToResponses(upstreamRes, res, String(chatReq.model), namespaceMap);
      } else {
        const chatJson = (await upstreamRes.json()) as Record<string, unknown>;
        const respJson = translateChatJsonToResponses(chatJson, String(chatReq.model), namespaceMap);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(respJson));
      }
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: `re-moss proxy error: ${err instanceof Error ? err.message : String(err)}`,
            },
          }),
        );
      } else {
        res.end();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    localAuthToken,
    port: addr.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
