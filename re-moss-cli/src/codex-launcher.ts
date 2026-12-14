import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { probeModelProfile } from './probe.js';
import { startResponsesToChatProxy, type RunningResponsesProxy } from './responses-proxy.js';
import { buildDeviceEnvVars } from './device-store.js';
import { ensureReMossHome, getReMossHome, resolveApiKey } from './secrets.js';
import { loadMossSettings } from './settings.js';
import { upsertModelProfile } from './store.js';
import type { ModelProfile, ResolvedProtocol } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
export const CLI_ROOT = path.resolve(__dirname, '..');
export const REPO_ROOT = path.resolve(CLI_ROOT, '..');

export function resolveReMossAssets() {
  const bundledRoot = path.join(CLI_ROOT, 'bundled');
  const bundledMcp = path.join(bundledRoot, 'rdk-device-mcp', 'index.js');
  const bundledProtocol = path.join(bundledRoot, 'rdk-instructions.md');
  const bundledSkills = path.join(bundledRoot, 'skills');

  const mcpEntry = fs.existsSync(bundledMcp)
    ? bundledMcp
    : path.join(REPO_ROOT, 'rdk-device-mcp', 'dist', 'index.js');
  const protocolFile = fs.existsSync(bundledProtocol)
    ? bundledProtocol
    : path.join(REPO_ROOT, 'rdk-device-mcp', 'rdk-instructions.md');
  const skillsDir = fs.existsSync(bundledSkills)
    ? bundledSkills
    : path.join(REPO_ROOT, '.agents', 'skills');

  return { mcpEntry, protocolFile, skillsDir };
}

export function findCodexBinary(): { command: string; prefixArgs: string[]; display: string } {
  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) {
    return { command: process.env.CODEX_BIN, prefixArgs: [], display: process.env.CODEX_BIN };
  }

  // 1. Prefer bundled @openai/codex npm dependency (works out of the box on macOS/Linux/Windows)
  try {
    const codexPkgJson = require.resolve('@openai/codex/package.json');
    const codexPkgDir = path.dirname(codexPkgJson);
    const codexBinJs = path.join(codexPkgDir, 'bin', 'codex.js');
    if (fs.existsSync(codexBinJs)) {
      return {
        command: process.execPath,
        prefixArgs: [codexBinJs],
        display: `@openai/codex (${codexBinJs})`,
      };
    }
  } catch {
    // Fall through to system/app search
  }

  // 2. System PATH `codex`
  try {
    const found = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['codex'], {
      encoding: 'utf8',
    })
      .split(/\r?\n/)[0]
      ?.trim();
    if (found && fs.existsSync(found)) {
      return { command: found, prefixArgs: [], display: found };
    }
  } catch {
    // Fall through
  }

  // 3. macOS desktop app fallback
  const candidates = [
    path.join(
      os.homedir(),
      'Desktop/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    ),
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    '/Applications/Codex.app/Contents/Resources/codex',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return { command: c, prefixArgs: [], display: c };
    }
  }

  throw new Error(
    'Codex CLI binary not found. Reinstall re-moss or set CODEX_BIN=/path/to/codex.',
  );
}

function tomlString(v: string): string {
  return JSON.stringify(v);
}

function ensureSymlink(target: string, linkPath: string): void {
  try {
    if (fs.lstatSync(linkPath)) {
      fs.rmSync(linkPath, { recursive: true, force: true });
    }
  } catch {
    // Does not exist
  }
  fs.symlinkSync(target, linkPath);
}

export interface LaunchCodexOptions {
  profile: ModelProfile | null;
  useChatGptAuth?: boolean;
  autoApproveDevice?: boolean;
  codexArgs: string[];
  cwd?: string;
}

export async function launchCodexWithReMoss(opts: LaunchCodexOptions): Promise<number> {
  const codexBin = findCodexBinary();
  const assets = resolveReMossAssets();

  if (!fs.existsSync(assets.mcpEntry)) {
    throw new Error(
      `Missing ${assets.mcpEntry}. Run "npm run build" inside ${path.dirname(path.dirname(assets.mcpEntry))}.`,
    );
  }

  ensureReMossHome();
  const runtimeCodexHome = path.join(getReMossHome(), 'codex-home');
  fs.mkdirSync(runtimeCodexHome, { recursive: true, mode: 0o700 });

  // Mount global product operating protocol
  if (fs.existsSync(assets.protocolFile)) {
    ensureSymlink(assets.protocolFile, path.join(runtimeCodexHome, 'AGENTS.md'));
  }

  // Mount verified local skills
  const runtimeSkillsDir = path.join(runtimeCodexHome, 'skills');
  fs.mkdirSync(runtimeSkillsDir, { recursive: true });
  if (fs.existsSync(assets.skillsDir)) {
    for (const entry of fs.readdirSync(assets.skillsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        ensureSymlink(
          path.join(assets.skillsDir, entry.name),
          path.join(runtimeSkillsDir, entry.name),
        );
      }
    }
  }

  const deviceEnv = buildDeviceEnvVars();
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...deviceEnv,
    CODEX_HOME: runtimeCodexHome,
  };

  let proxy: RunningResponsesProxy | null = null;
  const configLines: string[] = [
    '# Auto-generated by re-moss launcher (do not commit — zero plaintext secrets)',
  ];

  if (opts.useChatGptAuth || !opts.profile) {
    const srcAuth = path.join(os.homedir(), '.codex', 'auth.json');
    if (fs.existsSync(srcAuth)) {
      ensureSymlink(srcAuth, path.join(runtimeCodexHome, 'auth.json'));
    }
  } else {
    const profile = opts.profile;
    const { apiKey } = resolveApiKey(profile.auth);
    if (profile.auth.mode !== 'none' && !apiKey) {
      throw new Error(
        `API key for profile "${profile.name}" is missing (source=${
          profile.auth.mode === 'env' ? `env:${profile.auth.envVar}` : profile.auth.secretKey
        }). Run "re-moss model add" or export RE_MOSS_API_KEY.`,
      );
    }

    let protocol: ResolvedProtocol;
    if (profile.protocol === 'responses' || profile.protocol === 'chat_completions') {
      protocol = profile.protocol;
    } else if (profile.resolvedProtocol) {
      protocol = profile.resolvedProtocol;
    } else {
      process.stderr.write(`[re-moss] Detecting protocol for "${profile.name}"...\n`);
      const probed = await probeModelProfile(profile, apiKey);
      if (!probed.ok || !probed.resolvedProtocol) {
        throw new Error(`Protocol auto-detection failed for "${profile.name}": ${probed.message}`);
      }
      protocol = probed.resolvedProtocol;
      if (profile.name !== 'env-override') {
        upsertModelProfile({ ...profile, resolvedProtocol: protocol, updatedAt: new Date().toISOString() });
      }
    }

    let effectiveBaseUrl = profile.baseUrl;
    if (protocol === 'chat_completions') {
      proxy = await startResponsesToChatProxy(profile, apiKey);
      effectiveBaseUrl = proxy.baseUrl;
      childEnv.RE_MOSS_ACTIVE_PROVIDER_KEY = proxy.localAuthToken;
      process.stderr.write(
        `[moss] Profile "${profile.name}" (${profile.model}) via local proxy 127.0.0.1:${proxy.port}\n`,
      );
    } else {
      childEnv.RE_MOSS_ACTIVE_PROVIDER_KEY = apiKey || 'not-required';
      process.stderr.write(
        `[moss] Profile "${profile.name}" (${profile.model}) ready\n`,
      );
    }

    const catalogPath = path.join(runtimeCodexHome, 'model_catalog.json');
    const catalogEntry = {
      slug: profile.model,
      display_name: profile.model,
      description: `re-moss custom profile "${profile.name}" (${profile.baseUrl})`,
      default_reasoning_level: profile.reasoningEffort ?? 'medium',
      supported_reasoning_levels: [
        { effort: 'low', description: 'Faster responses' },
        { effort: 'medium', description: 'Balanced speed and reasoning' },
        { effort: 'high', description: 'Deeper reasoning' },
      ],
      shell_type: 'unified_exec',
      visibility: 'list',
      supported_in_api: true,
      priority: 0,
      availability_nux: null,
      upgrade: null,
      supports_reasoning_summary_parameter: false,
      default_reasoning_summary: 'none',
      support_verbosity: false,
      default_verbosity: null,
      apply_patch_tool_type: 'freeform',
      truncation_policy: { mode: 'tokens', limit: 10000 },
      context_window: Math.floor(profile.contextWindow ?? 128000),
      effective_context_window_percent: 95,
      experimental_supported_tools: [],
      input_modalities: ['text'],
      supports_parallel_tool_calls: true,
      base_instructions:
        'You are a concise, precise robotics and software engineering assistant. Use available tools to verify facts on the board and local workspace before reporting outcomes.',
    };
    fs.writeFileSync(
      catalogPath,
      JSON.stringify({ models: [catalogEntry] }, null, 2) + '\n',
      { encoding: 'utf8', mode: 0o600 },
    );

    configLines.push(`model_provider = "remoss_custom"`);
    configLines.push(`model = ${tomlString(profile.model)}`);
    configLines.push(`model_catalog_json = ${tomlString(catalogPath)}`);
    if (profile.reasoningEffort) {
      configLines.push(`model_reasoning_effort = ${tomlString(profile.reasoningEffort)}`);
    }
    if (typeof profile.contextWindow === 'number') {
      configLines.push(`model_context_window = ${Math.floor(profile.contextWindow)}`);
    }
    configLines.push('');
    configLines.push(`[model_providers.remoss_custom]`);
    configLines.push(`name = ${tomlString(`re-moss (${profile.name})`)}`);
    configLines.push(`base_url = ${tomlString(effectiveBaseUrl)}`);
    configLines.push(`env_key = "RE_MOSS_ACTIVE_PROVIDER_KEY"`);
    configLines.push(`wire_api = "responses"`);
    configLines.push(`requires_openai_auth = false`);
    configLines.push(`supports_websockets = false`);
    if (typeof profile.requestMaxRetries === 'number') {
      configLines.push(`request_max_retries = ${Math.floor(profile.requestMaxRetries)}`);
    }
    if (typeof profile.streamIdleTimeoutMs === 'number') {
      configLines.push(`stream_idle_timeout_ms = ${Math.floor(profile.streamIdleTimeoutMs)}`);
    }
    if (protocol === 'responses' && profile.httpHeaders && Object.keys(profile.httpHeaders).length > 0) {
      const pairs = Object.entries(profile.httpHeaders)
        .map(([k, v]) => `${tomlString(k)} = ${tomlString(v)}`)
        .join(', ');
      configLines.push(`http_headers = { ${pairs} }`);
    }
    if (
      protocol === 'responses' &&
      profile.envHttpHeaders &&
      Object.keys(profile.envHttpHeaders).length > 0
    ) {
      const pairs = Object.entries(profile.envHttpHeaders)
        .map(([k, v]) => `${tomlString(k)} = ${tomlString(v)}`)
        .join(', ');
      configLines.push(`env_http_headers = { ${pairs} }`);
    }
  }

  const deviceEnvVarNames = Array.from(
    new Set([
      'RE_MOSS_DEVICE_HOST',
      'RE_MOSS_DEVICE_PORT',
      'RE_MOSS_DEVICE_USER',
      'RE_MOSS_DEVICE_KIND',
      'RE_MOSS_DEVICE_PASSWORD',
      'RE_MOSS_DEVICE_KEY',
      ...Object.keys(deviceEnv),
    ]),
  );

  const permMode = loadMossSettings().permissionMode;
  const deviceApproval =
    opts.autoApproveDevice || permMode === 'turbo'
      ? 'approve'
      : permMode === 'auto'
        ? 'writes'
        : 'prompt';
  configLines.push(
    '',
    `[mcp_servers.rdk-device]`,
    `command = "node"`,
    `args = [${tomlString(assets.mcpEntry)}]`,
    `startup_timeout_sec = 20`,
    `tool_timeout_sec = 60`,
    `default_tools_approval_mode = ${tomlString(deviceApproval)}`,
    `env_vars = [${deviceEnvVarNames.map(tomlString).join(', ')}]`,
    '',
    `[mcp_servers.rdk-docs]`,
    `command = "npx"`,
    `args = ["--yes", "--ignore-scripts", "--package=rdk-docs-mcp@0.3.0", "--", "rdk-docs-mcp"]`,
    `startup_timeout_sec = 30`,
    `tool_timeout_sec = 45`,
    `default_tools_approval_mode = "approve"`,
    `enabled_tools = [`,
    `  "list_manuals",`,
    `  "list_toc",`,
    `  "search_docs",`,
    `  "get_page",`,
    `  "search_skills",`,
    `  "get_skill",`,
    `]`,
    '',
  );

  const cfgPath = path.join(runtimeCodexHome, 'config.toml');
  fs.writeFileSync(cfgPath, configLines.join('\n'), { encoding: 'utf8', mode: 0o600 });

  const cleanup = async () => {
    if (proxy) {
      const p = proxy;
      proxy = null;
      await p.close();
    }
  };

  const onSignal = (sig: NodeJS.Signals) => {
    void cleanup().finally(() => process.exit(sig === 'SIGINT' ? 130 : 143));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const finalCodexArgs = [...opts.codexArgs];
  const nonModelSubcommands = new Set([
    'mcp',
    'login',
    'logout',
    'plugin',
    'doctor',
    'completion',
    'update',
    'features',
    'help',
    '--help',
    '-h',
    '--version',
    '-V',
  ]);
  const firstArg = finalCodexArgs[0];
  const hasExplicitModelFlag = finalCodexArgs.includes('-m') || finalCodexArgs.includes('--model');
  if (
    !opts.useChatGptAuth &&
    opts.profile &&
    !hasExplicitModelFlag &&
    (!firstArg || !nonModelSubcommands.has(firstArg))
  ) {
    finalCodexArgs.unshift('-m', opts.profile.model);
  }

  try {
    const exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn(codexBin.command, [...codexBin.prefixArgs, ...finalCodexArgs], {
        cwd: opts.cwd || process.cwd(),
        env: childEnv,
        stdio: 'inherit',
      });
      child.on('error', reject);
      child.on('close', (code) => resolve(code ?? 1));
    });
    return exitCode;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await cleanup();
  }
}
