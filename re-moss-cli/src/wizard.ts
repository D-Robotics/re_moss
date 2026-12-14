import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { MODEL_PRESETS } from './presets.js';
import { fetchAvailableModels, probeModelProfile } from './probe.js';
import { maskSecret, normalizeSecretKey, saveSecret } from './secrets.js';
import { normalizeBaseUrl, upsertModelProfile, validateProfileName } from './store.js';
import type {
  AuthReference,
  ModelProfile,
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
  if (!Number.isFinite(n)) throw new Error(`Invalid number: ${raw}`);
  return n;
}

export async function runModelWizard(): Promise<ModelProfile | null> {
  const rl = readline.createInterface({ input, output });
  try {
    console.log('\n=== re-moss Model Configuration Wizard ===\n');
    console.log('Select a model provider preset:');
    MODEL_PRESETS.forEach((p, i) => {
      console.log(`  [${i + 1}] ${p.label} — ${p.hint}`);
    });

    const pickRaw = (await rl.question('\nPreset number [1-8] (default 8 = Custom): ')).trim() || '8';
    const idx = Number(pickRaw) - 1;
    if (!Number.isInteger(idx) || idx < 0 || idx >= MODEL_PRESETS.length) {
      throw new Error(`Invalid selection: ${pickRaw}`);
    }
    const preset = MODEL_PRESETS[idx];

    const defaultName = preset.id === 'custom' ? 'my-llm' : preset.id;
    const profileName = validateProfileName(
      (await rl.question(`Profile name (default "${defaultName}"): `)).trim() || defaultName,
    );

    const baseUrlRaw =
      (await rl.question(`Base URL (default "${preset.defaultBaseUrl}"): `)).trim() ||
      preset.defaultBaseUrl;
    const baseUrl = normalizeBaseUrl(baseUrlRaw);

    let auth: AuthReference = { mode: 'none' };
    let apiKeyForProbe: string | undefined;

    if (preset.requiresKey) {
      console.log('\nAPI Key storage mode:');
      console.log('  [1] Store locally in ~/.re_moss/secrets.env (chmod 600, zero plaintext in config)');
      console.log(`  [2] Reference an environment variable (e.g. ${preset.defaultEnvVar})`);
      console.log('  [3] No API key (unauthenticated local gateway)');
      const authChoice = (await rl.question('Choose [1-3] (default 1): ')).trim() || '1';

      if (authChoice === '1') {
        rl.pause();
        const key = await readSecretMasked('API Key (hidden): ');
        rl.resume();
        if (!key) throw new Error('API key cannot be empty for local secret store.');
        const secretKey = normalizeSecretKey(profileName);
        auth = { mode: 'secret_store', secretKey };
        apiKeyForProbe = key;
      } else if (authChoice === '2') {
        const envVar =
          (await rl.question(`Environment variable name (default "${preset.defaultEnvVar}"): `)).trim() ||
          preset.defaultEnvVar;
        auth = { mode: 'env', envVar };
        apiKeyForProbe = process.env[envVar]?.trim();
        if (!apiKeyForProbe) {
          console.log(`  Note: $${envVar} is not currently set in this shell.`);
        }
      } else {
        auth = { mode: 'none' };
      }
    }

    // Best-effort /models suggestion
    if (apiKeyForProbe || !preset.requiresKey) {
      process.stdout.write('Querying /models for suggestions...');
      const suggested = await fetchAvailableModels(baseUrl, apiKeyForProbe);
      if (suggested.length > 0) {
        console.log(` found ${suggested.length}:`);
        console.log(`  ${suggested.slice(0, 12).join(', ')}${suggested.length > 12 ? ' ...' : ''}`);
      } else {
        console.log(' (not available, enter model ID manually)');
      }
    }

    const modelPrompt = preset.defaultModel
      ? `Model ID (default "${preset.defaultModel}"): `
      : 'Model ID (required): ';
    const model = (await rl.question(modelPrompt)).trim() || preset.defaultModel;
    if (!model) throw new Error('Model ID is required.');

    let protocol: ProtocolPreference = preset.defaultProtocol;
    let reasoningEffort: ReasoningEffort | undefined;
    let temperature: number | undefined;
    let maxOutputTokens: number | undefined;
    let contextWindow: number | undefined;
    let httpHeaders: Record<string, string> | undefined;

    const adv = (await rl.question('\nConfigure advanced parameters (protocol/reasoning/temp/tokens/headers)? [y/N]: '))
      .trim()
      .toLowerCase();

    if (adv === 'y' || adv === 'yes') {
      const protoIn = (
        await rl.question(`Protocol [auto|responses|chat_completions] (default "${protocol}"): `)
      ).trim();
      if (protoIn === 'auto' || protoIn === 'responses' || protoIn === 'chat_completions') {
        protocol = protoIn;
      }

      const reIn = (await rl.question('Reasoning effort [low|medium|high] (blank=default): '))
        .trim()
        .toLowerCase();
      if (reIn === 'low' || reIn === 'medium' || reIn === 'high') {
        reasoningEffort = reIn;
      }

      temperature = parseOptionalNumber(await rl.question('Temperature (e.g. 0.2, blank=default): '));
      maxOutputTokens = parseOptionalNumber(
        await rl.question('Max output tokens (e.g. 8192, blank=default): '),
      );
      contextWindow = parseOptionalNumber(
        await rl.question('Context window tokens (e.g. 128000, blank=default): '),
      );

      const headerRaw = (
        await rl.question('Extra HTTP headers as Key=Value,Key2=Value2 (blank=none): ')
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

    const runProbe = (await rl.question('\nRun live connectivity + tool-calling probe before saving? [Y/n]: '))
      .trim()
      .toLowerCase();

    if (runProbe !== 'n' && runProbe !== 'no') {
      console.log(`Probing ${draft.baseUrl} with model "${draft.model}" (key=${maskSecret(apiKeyForProbe)})...`);
      const res = await probeModelProfile(draft, apiKeyForProbe);
      if (res.ok) {
        draft.resolvedProtocol = res.resolvedProtocol;
        console.log(`✅ Probe PASSED (${res.latencyMs}ms): ${res.message}`);
        for (const w of res.warnings) console.log(`⚠️  Warning: ${w}`);
      } else {
        console.log(`❌ Probe FAILED (${res.latencyMs}ms): ${res.message}`);
        for (const w of res.warnings) console.log(`⚠️  ${w}`);
        const forceSave = (await rl.question('Save profile anyway? [y/N]: ')).trim().toLowerCase();
        if (forceSave !== 'y' && forceSave !== 'yes') {
          console.log('Aborted without saving.');
          return null;
        }
      }
    }

    const setDef = (await rl.question(`Set "${profileName}" as default model profile? [Y/n]: `))
      .trim()
      .toLowerCase();

    if (auth.mode === 'secret_store' && apiKeyForProbe) {
      saveSecret(auth.secretKey, apiKeyForProbe);
    }
    upsertModelProfile(draft, setDef !== 'n' && setDef !== 'no');
    console.log(
      `\n✅ Saved model profile "${profileName}" (protocol=${draft.resolvedProtocol ?? draft.protocol}, auth=${draft.auth.mode}).`,
    );
    return draft;
  } finally {
    rl.close();
  }
}

export async function runModelKeyWizard(profile: ModelProfile): Promise<ModelProfile | null> {
  const rl = readline.createInterface({ input, output });
  try {
    console.log(`\n=== Rotate API Key for "${profile.name}" (${profile.model} @ ${profile.baseUrl}) ===\n`);
    rl.pause();
    const newKey = await readSecretMasked('New API Key (hidden): ');
    rl.resume();
    if (!newKey) {
      throw new Error('API key cannot be empty.');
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

    const runProbe = (await rl.question('Verify new key with live probe before saving? [Y/n]: '))
      .trim()
      .toLowerCase();
    if (runProbe !== 'n' && runProbe !== 'no') {
      console.log(`Probing ${updated.baseUrl} with new key (${maskSecret(newKey)})...`);
      const res = await probeModelProfile(updated, newKey);
      if (res.ok) {
        updated.resolvedProtocol = res.resolvedProtocol;
        console.log(`✅ Probe PASSED (${res.latencyMs}ms): ${res.message}`);
        for (const w of res.warnings) console.log(`⚠️  Warning: ${w}`);
      } else {
        console.log(`❌ Probe FAILED (${res.latencyMs}ms): ${res.message}`);
        const force = (await rl.question('Overwrite existing key anyway? [y/N]: '))
          .trim()
          .toLowerCase();
        if (force !== 'y' && force !== 'yes') {
          console.log('Aborted; existing key unchanged.');
          return null;
        }
      }
    }

    saveSecret(secretKey, newKey);
    upsertModelProfile(updated, false);
    console.log(`✅ Updated API key for "${updated.name}" (${maskSecret(newKey)}).`);
    return updated;
  } finally {
    rl.close();
  }
}
