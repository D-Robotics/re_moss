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

export async function readSecretMasked(promptText: string): Promise<string> {
  if (!input.isTTY) {
    const rl = readline.createInterface({ input, output });
    try {
      return (await rl.question(promptText)).trim();
    } finally {
      rl.close();
    }
  }

  return new Promise<string>((resolve) => {
    output.write(promptText);
    const wasRaw = input.isRaw;
    input.setRawMode(true);
    input.resume();
    let value = '';

    const onData = (buf: Buffer) => {
      const ch = buf.toString('utf8');
      if (ch === '\r' || ch === '\n') {
        input.setRawMode(Boolean(wasRaw));
        input.pause();
        input.off('data', onData);
        output.write('\n');
        resolve(value.trim());
        return;
      }
      if (ch === '\u0003') {
        input.setRawMode(Boolean(wasRaw));
        output.write('\n');
        process.exit(130);
      }
      if (ch === '\u007f' || ch === '\b') {
        if (value.length > 0) {
          value = value.slice(0, -1);
          output.write('\b \b');
        }
        return;
      }
      value += ch;
      output.write('*'.repeat(ch.length));
    };

    input.on('data', onData);
  });
}

function parseOptionalNumber(raw: string): number | undefined {
  const t = raw.trim();
  if (!t) return undefined;
  const n = Number(t);
  if (!Number.isFinite(n)) throw new Error(`无效数字：${raw}`);
  return n;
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
  rl: readline.Interface,
  baseUrl: string,
  apiKey: string | undefined,
  defaultModel: string,
): Promise<string> {
  process.stdout.write('正在拉取该网关可用模型列表...');
  const available = await fetchAvailableModels(baseUrl, apiKey);

  if (available.length === 0) {
    console.log(' 未返回列表，请手动输入模型 ID。');
    const prompt = defaultModel ? `模型 ID（默认 "${defaultModel}"）：` : '模型 ID（必填）：';
    const ans = (await rl.question(prompt)).trim() || defaultModel;
    if (!ans) throw new Error('模型 ID 不能为空。');
    return ans;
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
    const ans = (await rl.question(`选择编号 / 输入关键词筛选 / 或直接填模型 ID（${hint}）：`)).trim();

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
  const rl = readline.createInterface({ input, output });
  try {
    console.log('\n=== Moss 模型配置向导 ===\n');
    console.log('请选择模型服务商（也可直接粘贴 Base URL）：');
    MODEL_PRESETS.forEach((p, i) => {
      console.log(`  [${i + 1}] ${p.label} — ${p.hint}`);
    });

    const pickRaw =
      (await rl.question('\n选择 [1-8] 或直接粘贴 Base URL（默认 1=自定义网关，0 取消）：')).trim() || '1';
    if (pickRaw === '0' || pickRaw.toLowerCase() === 'q') {
      console.log('已取消配置。');
      return null;
    }

    let preset: PresetDefinition;
    let baseUrlRaw = '';

    if (/^https?:\/\//i.test(pickRaw)) {
      preset = MODEL_PRESETS[0]; // custom
      baseUrlRaw = pickRaw;
    } else {
      const idx = Number(pickRaw) - 1;
      if (!Number.isInteger(idx) || idx < 0 || idx >= MODEL_PRESETS.length) {
        throw new Error(`无效选项：${pickRaw}`);
      }
      preset = MODEL_PRESETS[idx];
    }

    if (!baseUrlRaw) {
      const urlPrompt = preset.defaultBaseUrl
        ? `Base URL（默认 ${preset.defaultBaseUrl}）：`
        : 'Base URL（如 https://your-gateway/v1）：';
      baseUrlRaw = (await rl.question(urlPrompt)).trim() || preset.defaultBaseUrl;
    }
    if (!baseUrlRaw) throw new Error('Base URL 不能为空。');
    const baseUrl = normalizeBaseUrl(baseUrlRaw);

    let auth: AuthReference = { mode: 'none' };
    let apiKeyForProbe: string | undefined;
    let pendingSecretValue: string | undefined;

    if (preset.requiresKey) {
      rl.pause();
      const rawKey = await readSecretMasked(
        'API Key（掩码隐藏；留空=免 Key，或填 env:变量名 引用环境变量）：',
      );
      rl.resume();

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
        // Placeholder secretKey — finalized once profileName is chosen below
        auth = { mode: 'secret_store', secretKey: '' };
        apiKeyForProbe = rawKey;
        pendingSecretValue = rawKey;
      }
    }

    const model = await pickModelInteractive(rl, baseUrl, apiKeyForProbe, preset.defaultModel);

    const autoName = suggestProfileName(preset.id, baseUrl, model);
    const nameIn = (
      await rl.question(
        `\n配置备注名（直接回车使用 "${autoName}"，输入 adv 可调高级参数）：`,
      )
    ).trim();

    let wantAdvanced = false;
    let profileName = autoName;
    if (nameIn.toLowerCase() === 'adv') {
      wantAdvanced = true;
    } else if (nameIn) {
      profileName = validateProfileName(nameIn);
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
        await rl.question(`接口协议 [auto|responses|chat_completions]（默认 "${protocol}"）：`)
      ).trim();
      if (protoIn === 'auto' || protoIn === 'responses' || protoIn === 'chat_completions') {
        protocol = protoIn;
      }

      const reIn = (await rl.question('推理强度 [low|medium|high]（留空默认）：'))
        .trim()
        .toLowerCase();
      if (reIn === 'low' || reIn === 'medium' || reIn === 'high') {
        reasoningEffort = reIn;
      }

      temperature = parseOptionalNumber(await rl.question('Temperature（如 0.2，留空默认）：'));
      maxOutputTokens = parseOptionalNumber(
        await rl.question('最大输出 Token（如 8192，留空默认）：'),
      );
      contextWindow = parseOptionalNumber(
        await rl.question('上下文窗口 Token（如 128000，留空默认）：'),
      );

      const headerRaw = (
        await rl.question('附加 HTTP 请求头 Key=Value,Key2=Value2（留空无）：')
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
      const forceSave = (await rl.question('探活未通过，仍要强行保存吗？[y/N]：'))
        .trim()
        .toLowerCase();
      if (forceSave !== 'y' && forceSave !== 'yes') {
        console.log('已取消保存。');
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
  } finally {
    rl.close();
  }
}

export async function runModelKeyWizard(profile: ModelProfile): Promise<ModelProfile | null> {
  const rl = readline.createInterface({ input, output });
  try {
    console.log(`\n=== Moss 更换 API Key："${profile.name}" (${profile.model}) ===\n`);
    rl.pause();
    const newKey = await readSecretMasked('新 API Key（掩码隐藏）：');
    rl.resume();
    if (!newKey) {
      console.log('未输入内容，已取消。');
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
      const force = (await rl.question('新 Key 验证失败，仍要覆盖旧 Key 吗？[y/N]：'))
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
  } finally {
    rl.close();
  }
}
