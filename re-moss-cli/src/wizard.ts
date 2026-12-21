import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { MODEL_PRESETS } from './presets.js';
import { fetchAvailableModels, probeModelProfile } from './probe.js';
import { maskSecret, normalizeSecretKey, saveSecret } from './secrets.js';
import { loadModelsStore, normalizeBaseUrl, upsertModelProfile, validateProfileName } from './store.js';
import type {
  AuthReference,
  ModelProfile,
  PresetDefinition,
  ProtocolPreference,
  ReasoningEffort,
} from './types.js';

/**
 * Extract and normalize an http(s) Base URL even if the user accidentally pasted
 * stray text before/after the URL (e.g. `uiErY https://example.com/v1`).
 * Never throws; returns null when no valid URL is present.
 */
export function extractValidBaseUrl(raw: string): { url: string; extracted: boolean } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return { url: normalizeBaseUrl(trimmed), extracted: false };
  } catch {
    const match = trimmed.match(/https?:\/\/[^\s"'<>]+/i);
    if (!match) return null;
    try {
      return { url: normalizeBaseUrl(match[0]), extracted: true };
    } catch {
      return null;
    }
  }
}

/**
 * Single-question line reader that closes its readline interface immediately,
 * ensuring zero lingering stdin listeners before raw-mode masked secret prompts.
 */
export async function askLine(promptText: string): Promise<string> {
  const rl = readline.createInterface({ input, output });
  try {
    return await rl.question(promptText);
  } finally {
    rl.close();
  }
}

/**
 * Masked secret reader. Returns `null` if the user cancels with Ctrl+C
 * (never terminates the parent Moss TUI process, and never echoes plaintext).
 */
export async function readSecretMasked(promptText: string): Promise<string | null> {
  if (!input.isTTY) {
    try {
      return (await askLine(promptText)).trim();
    } catch {
      return null;
    }
  }

  return new Promise<string | null>((resolve) => {
    output.write(promptText);
    const wasRaw = input.isRaw;
    input.setRawMode(true);
    input.resume();
    let value = '';

    const finish = (res: string | null) => {
      input.off('data', onData);
      input.setRawMode(Boolean(wasRaw));
      input.pause();
      output.write('\n');
      resolve(res);
    };

    const onData = (buf: Buffer) => {
      const str = buf.toString('utf8');
      if (str.includes('\u0003')) {
        finish(null);
        return;
      }

      // Ignore escape sequences (arrow keys, etc.)
      if (str.startsWith('\x1b')) {
        return;
      }

      let submit = false;
      for (const ch of str) {
        if (ch === '\r' || ch === '\n') {
          submit = true;
          break;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            output.write('\b \b');
          }
          continue;
        }
        if (ch < ' ') continue;
        value += ch;
        output.write('•');
      }

      if (submit) {
        finish(value.trim());
      }
    };

    input.on('data', onData);
  });
}

async function askOptionalNumber(promptText: string): Promise<number | undefined> {
  for (;;) {
    const raw = (await askLine(promptText)).trim();
    if (!raw) return undefined;
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
    console.log(`⚠️  "${raw}" 不是有效数字，请重新输入（或直接回车跳过）。`);
  }
}

export function suggestProfileName(presetId: string, baseUrl: string, model: string): string {
  let hostTag = presetId;
  if (presetId === 'custom') {
    try {
      const hostname = new URL(baseUrl).hostname.toLowerCase();
      if (hostname.includes('aliyuncs')) hostTag = 'aliyun';
      else if (hostname.includes('volces')) hostTag = 'ark';
      else if (hostname.includes('deepseek')) hostTag = 'deepseek';
      else if (hostname.includes('openrouter')) hostTag = 'openrouter';
      else if (hostname === '127.0.0.1' || hostname === 'localhost') hostTag = 'local';
      else {
        const parts = hostname.split('.').filter((p) => p && p !== 'api' && p !== 'llm' && p !== 'www');
        hostTag = parts[0] || 'custom';
      }
    } catch {
      hostTag = 'custom';
    }
  }

  const modelSlug = model
    .split('/')
    .pop()!
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);

  const base = `${hostTag}-${modelSlug || 'llm'}`
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

  const existing = new Set(loadModelsStore().profiles.map((p) => p.name));
  if (!existing.has(base)) return base;
  for (let i = 2; i < 50; i++) {
    const candidate = `${base}-${i}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36).slice(-4)}`;
}

async function pickModelInteractive(
  baseUrl: string,
  apiKey: string | undefined,
  defaultModel: string,
): Promise<string | null> {
  process.stdout.write('正在拉取该网关可用模型列表...');
  const available = await fetchAvailableModels(baseUrl, apiKey);

  if (available.length === 0) {
    console.log(' 未返回列表，请手动输入模型 ID。');
    for (;;) {
      const prompt = defaultModel
        ? `模型 ID（默认 "${defaultModel}"，输入 0 取消）：`
        : '模型 ID（必填，输入 0 取消）：';
      const ans = (await askLine(prompt)).trim();
      if (ans === '0') return null;
      const chosen = ans || defaultModel;
      if (chosen) return chosen;
      console.log('⚠️  模型 ID 不能为空，请重新输入（输入 0 取消）。');
    }
  }

  console.log(` 共发现 ${available.length} 个模型：`);
  let list = available;

  for (;;) {
    const display = list.slice(0, 15);
    display.forEach((m, i) => {
      console.log(`  [${String(i + 1).padStart(2)}] ${m}`);
    });
    if (list.length > 15) {
      console.log(`  ... 还有 ${list.length - 15} 个模型，输入关键词（如 deepseek / qwen）可筛选`);
    }

    const hint = defaultModel && list.includes(defaultModel) ? `默认 ${defaultModel}` : `默认 1`;
    const ans = (await askLine(`选择编号 / 输入关键词筛选 / 或直接填模型 ID（${hint}，0 取消）：`)).trim();

    if (ans === '0') return null;

    if (!ans) {
      if (defaultModel && list.includes(defaultModel)) return defaultModel;
      return display[0];
    }

    const num = Number(ans);
    if (Number.isInteger(num) && num >= 1 && num <= display.length) {
      return display[num - 1];
    }

    // Exact match in full model list -> use directly
    if (available.includes(ans)) {
      return ans;
    }

    // Keyword filter
    const filtered = available.filter((m) => m.toLowerCase().includes(ans.toLowerCase()));
    if (filtered.length === 1) {
      console.log(`  → 已匹配：${filtered[0]}`);
      return filtered[0];
    }
    if (filtered.length > 1) {
      console.log(`\n匹配 "${ans}" 的模型（共 ${filtered.length} 个）：`);
      list = filtered;
      continue;
    }

    // User typed a custom model ID not returned by /models
    return ans;
  }
}

export async function runModelWizard(): Promise<ModelProfile | null> {
  try {
    console.log('\n=== Moss 模型配置向导 ===\n');
    console.log('请选择模型服务商（也可直接粘贴 Base URL）：');
    MODEL_PRESETS.forEach((p, i) => {
      console.log(`  [${i + 1}] ${p.label} — ${p.hint}`);
    });

    let preset!: PresetDefinition;
    let baseUrl = '';

    // Step 1: Select preset (or paste Base URL directly) — retry cleanly on invalid input
    for (;;) {
      const pickRaw =
        (await askLine('\n选择 [1-8] 或直接粘贴 Base URL（默认 1=自定义网关，0 取消）：')).trim() || '1';
      if (pickRaw === '0' || pickRaw.toLowerCase() === 'q') {
        console.log('已取消配置，返回 Moss 对话。');
        return null;
      }

      const directUrl = extractValidBaseUrl(pickRaw);
      if (directUrl) {
        preset = MODEL_PRESETS[0]; // custom
        baseUrl = directUrl.url;
        if (directUrl.extracted) {
          console.log(`💡 已自动提取有效 Base URL：${baseUrl}`);
        }
        break;
      }

      const idx = Number(pickRaw) - 1;
      if (Number.isInteger(idx) && idx >= 0 && idx < MODEL_PRESETS.length) {
        preset = MODEL_PRESETS[idx];
        break;
      }

      console.log(`⚠️  无效选项 "${pickRaw}"，请输入 1-${MODEL_PRESETS.length}、粘贴 http(s):// 地址，或输入 0 取消。`);
    }

    // Step 2: Base URL (retry in-place on invalid URL, auto-extract if stray chars pasted)
    while (!baseUrl) {
      const urlPrompt = preset.defaultBaseUrl
        ? `Base URL（默认 ${preset.defaultBaseUrl}，输入 0 取消）：`
        : 'Base URL（如 https://your-gateway/v1，输入 0 取消）：';
      const raw = (await askLine(urlPrompt)).trim();
      if (raw === '0' || raw.toLowerCase() === 'q') {
        console.log('已取消配置，返回 Moss 对话。');
        return null;
      }
      const candidate = raw || preset.defaultBaseUrl;
      const parsed = extractValidBaseUrl(candidate);
      if (parsed) {
        baseUrl = parsed.url;
        if (parsed.extracted) {
          console.log(`💡 检测到粘贴内容包含多余字符，已自动提取地址：${baseUrl}`);
        }
        break;
      }
      console.log('⚠️  Base URL 格式无效（需要以 http:// 或 https:// 开头），请重新输入（输入 0 取消）。');
    }

    // Step 3: API Key (zero active readline interfaces -> zero plaintext echo!)
    let auth: AuthReference = { mode: 'none' };
    let apiKeyForProbe: string | undefined;
    let pendingSecretValue: string | undefined;

    if (preset.requiresKey) {
      const rawKey = await readSecretMasked(
        'API Key（掩码隐藏；留空=免 Key，填 env:变量名 引用环境变量，Ctrl+C 取消）：',
      );

      if (rawKey === null) {
        console.log('已取消配置，返回 Moss 对话。');
        return null;
      }
      if (!rawKey) {
        auth = { mode: 'none' };
      } else if (rawKey.toLowerCase().startsWith('env:')) {
        const envVar = rawKey.slice(4).trim() || preset.defaultEnvVar;
        auth = { mode: 'env', envVar };
        apiKeyForProbe = process.env[envVar]?.trim();
        if (!apiKeyForProbe) {
          console.log(`  提示：当前终端尚未设置 $${envVar}。`);
        }
      } else {
        auth = { mode: 'secret_store', secretKey: '' };
        apiKeyForProbe = rawKey;
        pendingSecretValue = rawKey;
      }
    }

    // Step 4: Model ID
    const model = await pickModelInteractive(baseUrl, apiKeyForProbe, preset.defaultModel);
    if (!model) {
      console.log('已取消配置，返回 Moss 对话。');
      return null;
    }

    // Step 5: Auto profile name (retry on invalid characters)
    const autoName = suggestProfileName(preset.id, baseUrl, model);
    let wantAdvanced = false;
    let profileName = autoName;

    for (;;) {
      const nameIn = (
        await askLine(
          `\n配置备注名（直接回车使用 "${autoName}"，输入 adv 可调高级参数，0 取消）：`,
        )
      ).trim();

      if (nameIn === '0') {
        console.log('已取消配置，返回 Moss 对话。');
        return null;
      }
      if (!nameIn) {
        profileName = autoName;
        break;
      }
      if (nameIn.toLowerCase() === 'adv') {
        wantAdvanced = true;
        profileName = autoName;
        break;
      }
      try {
        profileName = validateProfileName(nameIn);
        break;
      } catch {
        console.log('⚠️  备注名只能包含字母、数字、点、下划线或短横线（1-48 字符），请重新输入或直接回车。');
      }
    }

    if (auth.mode === 'secret_store') {
      auth = { mode: 'secret_store', secretKey: normalizeSecretKey(profileName) };
    }

    let protocol: ProtocolPreference = preset.defaultProtocol;
    let reasoningEffort: ReasoningEffort | undefined;
    let temperature: number | undefined;
    let maxOutputTokens: number | undefined;
    let contextWindow: number | undefined;
    let httpHeaders: Record<string, string> | undefined;

    if (wantAdvanced) {
      const protoIn = (
        await askLine(`接口协议 [auto|responses|chat_completions]（默认 "${protocol}"）：`)
      ).trim();
      if (protoIn === 'auto' || protoIn === 'responses' || protoIn === 'chat_completions') {
        protocol = protoIn;
      }

      const reIn = (await askLine('推理强度 [low|medium|high]（留空默认）：'))
        .trim()
        .toLowerCase();
      if (reIn === 'low' || reIn === 'medium' || reIn === 'high') {
        reasoningEffort = reIn;
      }

      temperature = await askOptionalNumber('Temperature（如 0.2，留空默认）：');
      maxOutputTokens = await askOptionalNumber('最大输出 Token（如 8192，留空默认）：');
      contextWindow = await askOptionalNumber('上下文窗口 Token（如 128000，留空默认）：');

      const headerRaw = (
        await askLine('附加 HTTP 请求头 Key=Value,Key2=Value2（留空无）：')
      ).trim();
      if (headerRaw) {
        httpHeaders = {};
        for (const pair of headerRaw.split(',')) {
          const eq = pair.indexOf('=');
          if (eq > 0) {
            httpHeaders[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
          }
        }
      }
    }

    const draft: ModelProfile = {
      name: profileName,
      preset: preset.id,
      baseUrl,
      model,
      protocol,
      auth,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(typeof temperature === 'number' ? { temperature } : {}),
      ...(typeof maxOutputTokens === 'number' ? { maxOutputTokens } : {}),
      ...(typeof contextWindow === 'number' ? { contextWindow } : {}),
      ...(httpHeaders && Object.keys(httpHeaders).length > 0 ? { httpHeaders } : {}),
      updatedAt: new Date().toISOString(),
    };

    console.log(
      `\n正在在线探活 ${draft.model} @ ${draft.baseUrl}（Key=${maskSecret(apiKeyForProbe)}）...`,
    );
    const res = await probeModelProfile(draft, apiKeyForProbe);
    if (res.ok) {
      draft.resolvedProtocol = res.resolvedProtocol;
      console.log(
        `✅ 探活通过 (${res.latencyMs}ms) · 协议=${res.resolvedProtocol} · 工具调用=${res.toolCallingSupported ? '支持' : '未知'}`,
      );
      for (const w of res.warnings) console.log(`⚠️  提示：${w}`);
    } else {
      console.log(`❌ 探活失败 (${res.latencyMs}ms)：${res.message}`);
      for (const w of res.warnings) console.log(`⚠️  ${w}`);
      const forceSave = (await askLine('探活未通过，仍要强行保存吗？[y/N]：'))
        .trim()
        .toLowerCase();
      if (forceSave !== 'y' && forceSave !== 'yes') {
        console.log('已取消保存，返回 Moss 对话。');
        return null;
      }
    }

    if (auth.mode === 'secret_store' && pendingSecretValue) {
      saveSecret(auth.secretKey, pendingSecretValue);
    }
    upsertModelProfile(draft, true);
    console.log(
      `\n✅ 已保存并设为默认模型："${profileName}"（${draft.model} · 协议=${draft.resolvedProtocol ?? draft.protocol}）`,
    );
    return draft;
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === 'ABORT_ERR' || code === 'ERR_USE_AFTER_CLOSE') {
      console.log('\n已取消配置，返回 Moss 对话。');
      return null;
    }
    console.log(`\n⚠️  配置未完成：${err instanceof Error ? err.message : String(err)}（已返回 Moss 对话）`);
    return null;
  }
}

export async function runModelKeyWizard(profile: ModelProfile): Promise<ModelProfile | null> {
  try {
    console.log(`\n=== Moss 更换 API Key："${profile.name}" (${profile.model}) ===\n`);
    const newKey = await readSecretMasked('新 API Key（掩码隐藏，Ctrl+C 取消）：');
    if (!newKey) {
      console.log('已取消更换，原 Key 保持不变。');
      return null;
    }

    const secretKey =
      profile.auth.mode === 'secret_store'
        ? profile.auth.secretKey
        : normalizeSecretKey(profile.name);
    const updated: ModelProfile = {
      ...profile,
      auth: { mode: 'secret_store', secretKey },
      updatedAt: new Date().toISOString(),
    };

    console.log(`正在用新 Key（${maskSecret(newKey)}）在线探活...`);
    const res = await probeModelProfile(updated, newKey);
    if (res.ok) {
      updated.resolvedProtocol = res.resolvedProtocol;
      console.log(`✅ 探活通过 (${res.latencyMs}ms) · 协议=${res.resolvedProtocol}`);
      for (const w of res.warnings) console.log(`⚠️  提示：${w}`);
    } else {
      console.log(`❌ 探活失败 (${res.latencyMs}ms)：${res.message}`);
      const force = (await askLine('新 Key 验证失败，仍要覆盖旧 Key 吗？[y/N]：'))
        .trim()
        .toLowerCase();
      if (force !== 'y' && force !== 'yes') {
        console.log('已取消，原 Key 保持不变。');
        return null;
      }
    }

    saveSecret(secretKey, newKey);
    upsertModelProfile(updated, false);
    console.log(`✅ 已更新 "${updated.name}" 的 API Key（${maskSecret(newKey)}）。`);
    return updated;
  } catch {
    console.log('\n已取消更换，返回 Moss 对话。');
    return null;
  }
}
