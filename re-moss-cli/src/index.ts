#!/usr/bin/env node
import fs from 'node:fs';
import { findCodexBinary, launchCodexWithReMoss, resolveReMossAssets } from './codex-launcher.js';
import {
  formatDeviceMask,
  getActiveDeviceSummary,
  loadDevicesStore,
  probeDeviceReachable,
  scanLanForSshDevices,
} from './device-store.js';
import { getPreset, isPresetId } from './presets.js';
import { probeModelProfile } from './probe.js';
import {
  getReMossHome,
  maskSecret,
  normalizeSecretKey,
  resolveApiKey,
  saveSecret,
} from './secrets.js';
import { formatPermissionMode, loadMossSettings } from './settings.js';
import {
  getModelsStorePath,
  loadModelsStore,
  normalizeBaseUrl,
  removeModelProfile,
  resolveActiveProfile,
  setDefaultProfile,
  upsertModelProfile,
  validateProfileName,
} from './store.js';
import { runMossTui } from './tui.js';
import type {
  AuthReference,
  ModelProfile,
  PresetId,
  ProtocolPreference,
  ReasoningEffort,
} from './types.js';
import { runModelKeyWizard, runModelWizard } from './wizard.js';

function printHelp(): void {
  console.log(`Moss (re-moss v0.2.9) — Standalone RDK Robotics CLI Agent

Usage:
  re-moss [options]                       Launch interactive Moss TUI (type / for /model, /device, /permissions, /key...)
  re-moss exec [options] "<prompt>"       Run a non-interactive task
  re-moss model add [flags]               Interactive wizard (or non-interactive with --base-url & --model)
  re-moss model list                      List configured model profiles (keys always masked)
  re-moss model show [name]               Show full non-secret details for a profile
  re-moss model use <name>                Switch default model profile
  re-moss model key [name]                Rotate/update API key for a profile (masked prompt + live probe)
  re-moss model test [name]               Live connectivity, protocol & tool-calling probe
  re-moss model remove <name>             Remove a model profile (and its stored secret)
  re-moss device list | scan              List saved RDK boards or scan local /24 LAN
  re-moss doctor                          Verify Moss runtime, RDK MCP, protocol, skill, model, device & permissions

Launch Options:
  -p, --profile <name>                    Use a specific model profile for this run
  -m, --model <id>                        Override model ID for this run
  --base-url <url>                        Override base URL for this run
  --protocol <auto|responses|chat_completions>
  --reasoning <low|medium|high>           Override reasoning effort
  --auto-approve-device                   Force Turbo auto-approve for rdk-device tools (default in v0.2.1+)
`);
}

function parseFlagMap(argv: string[]): { flags: Record<string, string[]>; positionals: string[] } {
  const flags: Record<string, string[]> = {};
  const positionals: string[] = [];
  const boolFlags = new Set(['no-auth', 'no-probe', 'default', 'json']);

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        const k = a.slice(2, eq);
        const v = a.slice(eq + 1);
        (flags[k] ??= []).push(v);
      } else {
        const k = a.slice(2);
        if (boolFlags.has(k)) {
          (flags[k] ??= []).push('true');
        } else {
          const v = argv[++i];
          if (v === undefined) throw new Error(`Missing value for --${k}`);
          (flags[k] ??= []).push(v);
        }
      }
    } else {
      positionals.push(a);
    }
  }
  return { flags, positionals };
}

function firstFlag(flags: Record<string, string[]>, key: string): string | undefined {
  return flags[key]?.[flags[key].length - 1];
}

function parseHeadersFlag(entries: string[] | undefined): Record<string, string> | undefined {
  if (!entries || entries.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const e of entries) {
    const eq = e.indexOf('=');
    if (eq <= 0) throw new Error(`Invalid header format "${e}", expected Key=Value`);
    out[e.slice(0, eq).trim()] = e.slice(eq + 1).trim();
  }
  return out;
}

async function handleModelCommand(argv: string[]): Promise<void> {
  const sub = argv[0];
  const rest = argv.slice(1);

  if (!sub || sub === 'help' || sub === '--help') {
    printHelp();
    return;
  }

  if (sub === 'list') {
    const store = loadModelsStore();
    if (store.profiles.length === 0) {
      console.log('No model profiles configured. Run "re-moss model add" to configure one.');
      return;
    }
    console.log(`Configured model profiles (${getModelsStorePath()}):\n`);
    for (const p of store.profiles) {
      const def = store.defaultProfile === p.name ? '*' : ' ';
      const { apiKey, source } = resolveApiKey(p.auth);
      const proto = p.resolvedProtocol ? `${p.protocol}->${p.resolvedProtocol}` : p.protocol;
      console.log(
        `${def} ${p.name.padEnd(16)} model=${p.model.padEnd(24)} proto=${proto.padEnd(22)} auth=${source}(${maskSecret(apiKey)}) url=${p.baseUrl}`,
      );
    }
    return;
  }

  if (sub === 'show') {
    const profile = resolveActiveProfile({ profileName: rest[0] });
    if (!profile) {
      console.log('No model profile found.');
      process.exit(1);
    }
    const { apiKey, source } = resolveApiKey(profile.auth);
    console.log(
      JSON.stringify(
        {
          ...profile,
          resolvedAuth: { source, maskedKey: maskSecret(apiKey) },
        },
        null,
        2,
      ),
    );
    return;
  }

  if (sub === 'use') {
    const name = rest[0];
    if (!name) throw new Error('Usage: re-moss model use <profile-name>');
    setDefaultProfile(name);
    console.log(`Default model profile set to "${name}".`);
    return;
  }

  if (sub === 'key') {
    const { flags, positionals } = parseFlagMap(rest);
    const targetName = positionals[0] || firstFlag(flags, 'name');
    const profile = resolveActiveProfile({ profileName: targetName });
    if (!profile || profile.name === 'env-override') {
      throw new Error('No saved model profile found. Run "re-moss model add" first.');
    }

    const cliKey = firstFlag(flags, 'api-key');
    const cliEnv = firstFlag(flags, 'api-key-env');
    if (!cliKey && !cliEnv) {
      await runModelKeyWizard(profile);
      return;
    }

    let auth: AuthReference;
    let keyForProbe: string | undefined;
    if (cliEnv) {
      auth = { mode: 'env', envVar: cliEnv };
      keyForProbe = process.env[cliEnv]?.trim();
    } else {
      const secretKey =
        profile.auth.mode === 'secret_store'
          ? profile.auth.secretKey
          : normalizeSecretKey(profile.name);
      auth = { mode: 'secret_store', secretKey };
      keyForProbe = cliKey!;
    }

    const updated: ModelProfile = {
      ...profile,
      auth,
      updatedAt: new Date().toISOString(),
    };

    if (firstFlag(flags, 'no-probe') !== 'true') {
      const probe = await probeModelProfile(updated, keyForProbe);
      if (!probe.ok) {
        throw new Error(`New key probe failed (existing key kept unchanged): ${probe.message}`);
      }
      updated.resolvedProtocol = probe.resolvedProtocol;
      console.log(`✅ Probe PASSED (${probe.latencyMs}ms): protocol=${probe.resolvedProtocol}`);
    }

    if (auth.mode === 'secret_store' && keyForProbe) {
      saveSecret(auth.secretKey, keyForProbe);
    }
    upsertModelProfile(updated, false);
    console.log(
      `✅ Updated API key for "${updated.name}" (auth=${auth.mode}, key=${maskSecret(keyForProbe)}).`,
    );
    return;
  }

  if (sub === 'remove' || sub === 'rm') {
    const name = rest[0];
    if (!name) throw new Error('Usage: re-moss model remove <profile-name>');
    removeModelProfile(name, true);
    console.log(`Removed model profile "${name}".`);
    return;
  }

  if (sub === 'test') {
    const profile = resolveActiveProfile({ profileName: rest[0] });
    if (!profile) {
      throw new Error('No model profile configured. Run "re-moss model add" first.');
    }
    const { apiKey, source } = resolveApiKey(profile.auth);
    console.log(
      `Probing "${profile.name}" (model=${profile.model}, url=${profile.baseUrl}, auth=${source}:${maskSecret(apiKey)})...`,
    );
    const res = await probeModelProfile(profile, apiKey);
    if (res.ok) {
      if (res.resolvedProtocol && profile.name !== 'env-override') {
        upsertModelProfile({
          ...profile,
          resolvedProtocol: res.resolvedProtocol,
          updatedAt: new Date().toISOString(),
        });
      }
      console.log(
        `✅ PASS (${res.latencyMs}ms) | protocol=${res.resolvedProtocol} | tool_calling=${res.toolCallingSupported ? 'yes' : 'NO'}`,
      );
      console.log(`   ${res.message}`);
      for (const w of res.warnings) console.log(`⚠️  ${w}`);
      return;
    }
    console.error(`❌ FAIL (${res.latencyMs}ms): ${res.message}`);
    for (const w of res.warnings) console.error(`⚠️  ${w}`);
    process.exit(1);
  }

  if (sub === 'add' || sub === 'set') {
    if (rest.length === 0) {
      await runModelWizard();
      return;
    }
    const { flags } = parseFlagMap(rest);
    const presetRaw = firstFlag(flags, 'preset') || 'custom';
    if (!isPresetId(presetRaw)) {
      throw new Error(`Unknown preset "${presetRaw}".`);
    }
    const presetId: PresetId = presetRaw;
    const preset = getPreset(presetId)!;

    const name = validateProfileName(firstFlag(flags, 'name') || (presetId === 'custom' ? 'custom' : presetId));
    const baseUrl = normalizeBaseUrl(firstFlag(flags, 'base-url') || preset.defaultBaseUrl);
    const model = firstFlag(flags, 'model') || preset.defaultModel;
    if (!model) throw new Error('--model is required.');

    const protoRaw = (firstFlag(flags, 'protocol') || preset.defaultProtocol) as ProtocolPreference;
    if (!['auto', 'responses', 'chat_completions'].includes(protoRaw)) {
      throw new Error(`Invalid --protocol "${protoRaw}".`);
    }

    const reasoningRaw = firstFlag(flags, 'reasoning') as ReasoningEffort | undefined;
    if (reasoningRaw && !['low', 'medium', 'high'].includes(reasoningRaw)) {
      throw new Error(`Invalid --reasoning "${reasoningRaw}".`);
    }

    let auth: AuthReference;
    let rawApiKey: string | undefined;
    if (firstFlag(flags, 'no-auth') === 'true') {
      auth = { mode: 'none' };
    } else if (firstFlag(flags, 'api-key-env')) {
      const envVar = firstFlag(flags, 'api-key-env')!;
      auth = { mode: 'env', envVar };
      rawApiKey = process.env[envVar]?.trim();
    } else if (firstFlag(flags, 'api-key')) {
      rawApiKey = firstFlag(flags, 'api-key')!;
      const secretKey = normalizeSecretKey(name);
      auth = { mode: 'secret_store', secretKey };
    } else if (!preset.requiresKey) {
      auth = { mode: 'none' };
    } else {
      auth = { mode: 'env', envVar: preset.defaultEnvVar };
      rawApiKey = process.env[preset.defaultEnvVar]?.trim();
    }

    const tempRaw = firstFlag(flags, 'temperature');
    const maxTokRaw = firstFlag(flags, 'max-tokens');
    const ctxRaw = firstFlag(flags, 'context-window');
    const httpHeaders = parseHeadersFlag(flags.header);
    const envHttpHeaders = parseHeadersFlag(flags['env-header']);

    const profile: ModelProfile = {
      name,
      preset: presetId,
      baseUrl,
      model,
      protocol: protoRaw,
      auth,
      ...(reasoningRaw ? { reasoningEffort: reasoningRaw } : {}),
      ...(tempRaw !== undefined ? { temperature: Number(tempRaw) } : {}),
      ...(maxTokRaw !== undefined ? { maxOutputTokens: Number(maxTokRaw) } : {}),
      ...(ctxRaw !== undefined ? { contextWindow: Number(ctxRaw) } : {}),
      ...(httpHeaders ? { httpHeaders } : {}),
      ...(envHttpHeaders ? { envHttpHeaders } : {}),
      updatedAt: new Date().toISOString(),
    };

    if (firstFlag(flags, 'no-probe') !== 'true') {
      const probe = await probeModelProfile(profile, rawApiKey);
      if (!probe.ok) {
        throw new Error(`Probe failed (pass --no-probe to force save): ${probe.message}`);
      }
      profile.resolvedProtocol = probe.resolvedProtocol;
      console.log(
        `✅ Probe PASSED (${probe.latencyMs}ms): protocol=${probe.resolvedProtocol}, tool_calling=${probe.toolCallingSupported}`,
      );
      for (const w of probe.warnings) console.log(`⚠️  ${w}`);
    }

    if (auth.mode === 'secret_store' && rawApiKey) {
      saveSecret(auth.secretKey, rawApiKey);
    }
    upsertModelProfile(profile, firstFlag(flags, 'default') === 'true');
    console.log(`✅ Saved model profile "${name}" (${profile.model} @ ${profile.baseUrl}).`);
    return;
  }

  throw new Error(`Unknown model subcommand: ${sub}`);
}

async function handleDoctor(): Promise<void> {
  const assets = resolveReMossAssets();
  let ok = true;
  const check = (label: string, pass: boolean, detail: string) => {
    if (!pass) ok = false;
    console.log(`${pass ? '✅' : '❌'} ${label}: ${detail}`);
  };

  try {
    findCodexBinary();
    check('Moss engine runtime', true, 'bundled runtime ready');
  } catch (err) {
    check('Moss engine runtime', false, err instanceof Error ? err.message : String(err));
  }

  check('rdk-device-mcp dist', fs.existsSync(assets.mcpEntry), assets.mcpEntry);
  check('Global RDK protocol', fs.existsSync(assets.protocolFile), assets.protocolFile);
  check(
    'rdk-board-diagnostics skill',
    fs.existsSync(`${assets.skillsDir}/rdk-board-diagnostics/SKILL.md`),
    `${assets.skillsDir}/rdk-board-diagnostics/SKILL.md`,
  );

  const active = resolveActiveProfile();
  if (active) {
    const { apiKey, source } = resolveApiKey(active.auth);
    check(
      'Active model profile',
      active.auth.mode === 'none' || Boolean(apiKey),
      `${active.name} (${active.model}, proto=${active.resolvedProtocol ?? active.protocol}, auth=${source}:${maskSecret(apiKey)})`,
    );
  } else {
    check(
      'Active model profile',
      true,
      `none in ${getReMossHome()} (configure interactively via /model inside Moss)`,
    );
  }

  const dev = getActiveDeviceSummary();
  const devOnline = dev.device
    ? await probeDeviceReachable(dev.device.host, dev.device.port, 500)
    : false;
  check(
    'Active RDK device',
    true,
    dev.device
      ? `${devOnline ? 'online' : 'offline'} · ${formatDeviceMask(dev.device)}`
      : 'none (configure interactively via /device inside Moss)',
  );

  const settings = loadMossSettings();
  check('Permission mode', true, formatPermissionMode(settings.permissionMode));

  if (!ok) process.exit(1);
}

async function handleDeviceCommand(argv: string[]): Promise<void> {
  const sub = argv[0] || 'list';
  if (sub === 'list') {
    const store = loadDevicesStore();
    if (store.devices.length === 0) {
      const envDev = getActiveDeviceSummary();
      if (envDev.device) {
        console.log(`Active device (env): ${formatDeviceMask(envDev.device)}`);
      } else {
        console.log('No saved devices. Launch `re-moss` and run `/device` to scan or add a board.');
      }
      return;
    }
    for (const d of store.devices) {
      const def = store.defaultDeviceId === d.deviceId ? '*' : ' ';
      console.log(`${def} ${d.deviceId.padEnd(18)} ${formatDeviceMask(d)}`);
    }
    return;
  }
  if (sub === 'scan') {
    console.log('Scanning local /24 network for SSH port 22 devices...');
    const ips = await scanLanForSshDevices(argv[1]);
    if (ips.length === 0) console.log('No SSH devices found.');
    else ips.forEach((ip) => console.log(`  - ${ip}`));
    return;
  }
  throw new Error(`Unknown device subcommand: ${sub}. Use "list" or "scan" (or /device inside Moss).`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const first = argv[0];

  if (first === '-h' || first === '--help' || first === 'help') {
    printHelp();
    return;
  }
  if (first === 'model' || first === 'models') {
    await handleModelCommand(argv.slice(1));
    return;
  }
  if (first === 'device' || first === 'devices') {
    await handleDeviceCommand(argv.slice(1));
    return;
  }
  if (first === 'doctor') {
    await handleDoctor();
    return;
  }

  // Parse Moss launcher options before deciding TUI vs non-interactive exec
  let profileName: string | undefined;
  let modelOverride: string | undefined;
  let baseUrlOverride: string | undefined;
  let protocolOverride: ProtocolPreference | undefined;
  let reasoningOverride: ReasoningEffort | undefined;
  let useChatGptAuth = false;
  let autoApproveDevice = false;
  const forwardArgs: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-p' || a === '--profile') profileName = argv[++i];
    else if (a === '-m' || a === '--model') modelOverride = argv[++i];
    else if (a === '--base-url') baseUrlOverride = argv[++i];
    else if (a === '--protocol') protocolOverride = argv[++i] as ProtocolPreference;
    else if (a === '--reasoning') reasoningOverride = argv[++i] as ReasoningEffort;
    else if (a === '--use-chatgpt-auth') useChatGptAuth = true;
    else if (a === '--auto-approve-device') autoApproveDevice = true;
    else forwardArgs.push(a);
  }

  // Default interactive mode: launch 100% Moss-branded TUI with live `/` commands
  if (forwardArgs.length === 0) {
    const exitCode = await runMossTui({
      profileName,
      modelOverride,
      baseUrlOverride,
      protocolOverride,
      reasoningOverride,
      useChatGptAuth,
      autoApproveDevice,
    });
    process.exit(exitCode);
  }

  // Non-interactive subcommands (e.g. `re-moss exec "..."`)
  let profile = useChatGptAuth
    ? null
    : resolveActiveProfile({
        profileName,
        modelOverride,
        baseUrlOverride,
        protocolOverride,
        reasoningOverride,
      });

  if (!useChatGptAuth && !profile) {
    throw new Error(
      'No model profile configured. Launch `re-moss` and run `/model`, or run `re-moss model add`.',
    );
  }

  const exitCode = await launchCodexWithReMoss({
    profile,
    useChatGptAuth,
    autoApproveDevice,
    codexArgs: forwardArgs,
  });
  process.exit(exitCode);
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
