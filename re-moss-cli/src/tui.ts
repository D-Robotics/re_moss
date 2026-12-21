import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { askBtwSideQuestion } from './btw.js';
import { resolveReMossAssets } from './codex-launcher.js';
import {
  formatDeviceMask,
  getActiveDeviceSummary,
  loadDevicesStore,
  normalizeDeviceSecretKey,
  probeDeviceReachable,
  removeSavedDevice,
  scanLanForSshDevices,
  switchSavedDevice,
  testDeviceSsh,
  upsertSavedDevice,
  type SavedDevice,
} from './device-store.js';
import { MossEngineClient, type ApprovalRequestEvent, type ToolEvent } from './engine-client.js';
import { fetchAvailableModels } from './probe.js';
import { maskSecret, resolveApiKey } from './secrets.js';
import {
  formatPermissionMode,
  loadMossSettings,
  saveMossSettings,
  type PermissionMode,
  type ToolDisplayMode,
} from './settings.js';
import { loadModelsStore, resolveActiveProfile, setDefaultProfile, upsertModelProfile } from './store.js';
import { StreamMarkdownRenderer } from './markdown-stream.js';
import { ToolActivityPresenter, truncateVisual } from './tool-presenter.js';
import type { ModelProfile } from './types.js';
import { askLine, readSecretMasked, runModelKeyWizard, runModelWizard } from './wizard.js';

const MOSS_VERSION = '0.4.0';

// ANSI styling helpers (zero external dependencies)
const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
  blue: '\x1b[34m',
  bgSelect: '\x1b[48;5;238m',
};

interface SlashCommandDef {
  cmd: string;
  desc: string;
}

export const SLASH_COMMANDS: readonly SlashCommandDef[] = [
  { cmd: '/btw', desc: '旁路快问（不打断当前任务、不污染主上下文，执行中也能直接用）' },
  { cmd: '/plan', desc: '切换只读规划模式（只查证出方案，绝不擅自改代码/动板卡）' },
  { cmd: '/compact', desc: '压缩当前对话上下文（长任务省 Token、防降智）' },
  { cmd: '/undo', desc: '回退上一轮对话（走偏时一键撤回）' },
  { cmd: '/resume', desc: '列出并恢复历史 Moss 会话' },
  { cmd: '/diff', desc: '查看当前目录的 Git 代码改动摘要' },
  { cmd: '/copy', desc: '一键复制上一条 Moss 回复到剪贴板' },
  { cmd: '/model', desc: '配置或切换模型、Base URL 与 API Key（支持在线拉取模型列表）' },
  { cmd: '/device', desc: '扫描局域网或连接/切换 RDK 开发板（IP / 用户名 / 掩码密码）' },
  { cmd: '/permissions', desc: '切换执行权限模式：Turbo 全自动(默认) / Auto / Review' },
  { cmd: '/key', desc: '快捷更换当前模型的 API Key（掩码输入 + 覆盖前在线探活）' },
  { cmd: '/skills', desc: '查看已加载的 Moss 通用诊断 Skill 与官方文档桥接' },
  { cmd: '/doctor', desc: '检查 Moss 运行环境、模型配置、板卡连接与工具状态' },
  { cmd: '/new', desc: '清空当前上下文，开启一轮全新的 Moss 对话' },
  { cmd: '/help', desc: '显示全部斜杠命令与快捷键说明' },
  { cmd: '/exit', desc: '退出 Moss' },
];

function filterSlashCommands(line: string): SlashCommandDef[] {
  if (!line.startsWith('/')) return [];
  const token = line.split(/\s+/)[0].toLowerCase();
  if (line.includes(' ')) return [];
  return SLASH_COMMANDS.filter((c) => c.cmd.startsWith(token));
}

function charDisplayWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff)
  ) {
    return 2;
  }
  return 1;
}

function stringDisplayWidth(str: string): number {
  let w = 0;
  for (const ch of str) w += charDisplayWidth(ch);
  return w;
}

function padRightVisual(str: string, width: number): string {
  const w = stringDisplayWidth(str);
  return w >= width ? str : str + ' '.repeat(width - w);
}

/**
 * Interactive raw-TTY prompt with live `/` slash-command autocomplete popup,
 * ↑/↓ selection, Tab completion, history navigation, and full CJK wide-char support.
 */
async function readPromptWithSlashMenu(
  promptLabel: string,
  history: string[],
  initialBuffer = '',
): Promise<string | null> {
  if (!input.isTTY || !output.isTTY) {
    const rl = readline.createInterface({ input, output });
    try {
      const ans = await rl.question(promptLabel);
      return ans;
    } catch {
      return null;
    } finally {
      rl.close();
    }
  }

  return new Promise<string | null>((resolve) => {
    const promptPlainLen = stringDisplayWidth(promptLabel.replace(/\x1b\[[0-9;]*m/g, ''));
    let buffer = initialBuffer;
    let cursor = Array.from(initialBuffer).length; // code-point index
    let menuIndex = 0;
    let renderedMenuLines = 0;
    let historyIdx = history.length;
    let savedDraft = '';

    const toChars = (s: string) => Array.from(s);

    const clearMenu = () => {
      if (renderedMenuLines <= 0) return;
      output.write('\x1b7'); // save cursor
      for (let i = 0; i < renderedMenuLines; i++) {
        output.write('\n\x1b[2K\r');
      }
      output.write('\x1b8'); // restore cursor
      renderedMenuLines = 0;
    };

    const render = () => {
      const matches = filterSlashCommands(buffer);
      if (menuIndex >= matches.length) menuIndex = Math.max(0, matches.length - 1);

      // Clear previous menu below line
      clearMenu();

      // Redraw prompt + current buffer
      output.write(`\r\x1b[2K${promptLabel}${buffer}`);

      // Compute visual cursor column
      const beforeCursor = toChars(buffer).slice(0, cursor).join('');
      const targetCol = promptPlainLen + stringDisplayWidth(beforeCursor) + 1;

      if (matches.length > 0) {
        const cols = Math.max(60, output.columns || 80);
        const lines: string[] = [];
        lines.push(`${C.dim}  ┌─ 命令提示 (↑/↓ 选择 · Tab 补全 · Enter 执行 · Esc 关闭)${C.reset}`);
        matches.forEach((m, idx) => {
          const selected = idx === menuIndex;
          const prefix = selected ? `${C.cyan}${C.bold}  ▸ ` : '    ';
          const cmdPad = m.cmd.padEnd(14);
          const maxDesc = Math.max(20, cols - 24);
          const descText =
            stringDisplayWidth(m.desc) > maxDesc ? m.desc.slice(0, Math.floor(maxDesc / 2)) + '…' : m.desc;
          if (selected) {
            lines.push(`${C.bgSelect}${prefix}${cmdPad}${C.reset}${C.bgSelect} ${descText}${C.reset}`);
          } else {
            lines.push(`${prefix}${C.cyan}${cmdPad}${C.reset} ${C.dim}${descText}${C.reset}`);
          }
        });

        // Print menu lines below current line without losing prompt cursor position
        output.write('\n');
        for (let i = 0; i < lines.length; i++) {
          output.write(`\x1b[2K${lines[i]}${i < lines.length - 1 ? '\n' : ''}`);
        }
        renderedMenuLines = lines.length;
        // Move cursor back up to prompt line and exact column
        output.write(`\x1b[${renderedMenuLines}A\r\x1b[${targetCol}G`);
      } else {
        output.write(`\r\x1b[${targetCol}G`);
      }
    };

    const wasRaw = input.isRaw;
    input.setRawMode(true);
    input.resume();

    const finish = (value: string | null) => {
      clearMenu();
      input.off('data', onData);
      input.setRawMode(Boolean(wasRaw));
      input.pause();
      output.write('\n');
      resolve(value);
    };

    const onData = (rawBuf: Buffer) => {
      const data = rawBuf.toString('utf8');
      const chars = toChars(buffer);

      // Handle escape sequences (arrows, home, end, delete)
      if (data === '\x1b[A') {
        // Up arrow
        const matches = filterSlashCommands(buffer);
        if (matches.length > 0) {
          menuIndex = (menuIndex - 1 + matches.length) % matches.length;
        } else if (history.length > 0 && historyIdx > 0) {
          if (historyIdx === history.length) savedDraft = buffer;
          historyIdx--;
          buffer = history[historyIdx];
          cursor = toChars(buffer).length;
        }
        render();
        return;
      }
      if (data === '\x1b[B') {
        // Down arrow
        const matches = filterSlashCommands(buffer);
        if (matches.length > 0) {
          menuIndex = (menuIndex + 1) % matches.length;
        } else if (historyIdx < history.length) {
          historyIdx++;
          buffer = historyIdx === history.length ? savedDraft : history[historyIdx];
          cursor = toChars(buffer).length;
        }
        render();
        return;
      }
      if (data === '\x1b[D') {
        if (cursor > 0) cursor--;
        render();
        return;
      }
      if (data === '\x1b[C') {
        if (cursor < chars.length) cursor++;
        render();
        return;
      }
      if (data === '\x1b[3~') {
        // Forward delete
        if (cursor < chars.length) {
          chars.splice(cursor, 1);
          buffer = chars.join('');
          render();
        }
        return;
      }
      if (data === '\x1b') {
        // Bare Esc: clear slash popup / buffer
        if (buffer.length > 0) {
          buffer = '';
          cursor = 0;
          menuIndex = 0;
          render();
        }
        return;
      }

      // Ctrl+C
      if (data === '\u0003') {
        if (buffer.length > 0) {
          buffer = '';
          cursor = 0;
          menuIndex = 0;
          render();
        } else {
          finish(null);
        }
        return;
      }

      // Ctrl+D on empty line -> exit
      if (data === '\u0004' && buffer.length === 0) {
        finish('/exit');
        return;
      }

      // Ctrl+A / Ctrl+E / Ctrl+U
      if (data === '\u0001') {
        cursor = 0;
        render();
        return;
      }
      if (data === '\u0005') {
        cursor = chars.length;
        render();
        return;
      }
      if (data === '\u0015') {
        buffer = '';
        cursor = 0;
        render();
        return;
      }

      // Tab -> autocomplete selected slash command
      if (data === '\t') {
        const matches = filterSlashCommands(buffer);
        if (matches.length > 0) {
          buffer = matches[menuIndex].cmd;
          cursor = toChars(buffer).length;
          render();
        }
        return;
      }

      // Enter
      if (data === '\r' || data === '\n') {
        const matches = filterSlashCommands(buffer);
        if (matches.length > 0 && buffer.startsWith('/') && !buffer.includes(' ')) {
          const chosen = matches[menuIndex].cmd;
          buffer = chosen;
          cursor = toChars(buffer).length;
          render();
          finish(chosen);
          return;
        }
        finish(buffer);
        return;
      }

      // Backspace
      if (data === '\u007f' || data === '\b') {
        if (cursor > 0) {
          chars.splice(cursor - 1, 1);
          cursor--;
          buffer = chars.join('');
          menuIndex = 0;
          render();
        }
        return;
      }

      // Ignore unknown escape sequences
      if (data.startsWith('\x1b')) return;

      // Normal printable text (including pasted text, fast typing + Enter, or CJK IME commits)
      const cleaned = data.replace(/\r\n?/g, '\n');
      if (cleaned.includes('\n')) {
        const trailingEnter = cleaned.endsWith('\n');
        const body = trailingEnter ? cleaned.slice(0, -1) : cleaned;
        if (body.length > 0) {
          const flat = body.replace(/\n+/g, ' ');
          const insertChars = toChars(flat);
          chars.splice(cursor, 0, ...insertChars);
          cursor += insertChars.length;
          buffer = chars.join('');
          menuIndex = 0;
        }
        if (trailingEnter && !body.includes('\n')) {
          const matches = filterSlashCommands(buffer);
          if (matches.length > 0 && buffer.startsWith('/') && !buffer.includes(' ')) {
            const chosen = matches[menuIndex].cmd;
            buffer = chosen;
            cursor = toChars(buffer).length;
            render();
            finish(chosen);
            return;
          }
          render();
          finish(buffer);
          return;
        }
        render();
        return;
      }

      const insertChars = toChars(cleaned);
      chars.splice(cursor, 0, ...insertChars);
      cursor += insertChars.length;
      buffer = chars.join('');
      menuIndex = 0;
      render();
    };

    input.on('data', onData);
    render();
  });
}

async function runDeviceInteractiveMenu(): Promise<boolean> {
  const store = loadDevicesStore();
  const active = getActiveDeviceSummary();

  console.log(`\n${C.bold}${C.cyan}=== Moss 设备管理 (/device) ===${C.reset}`);
  if (store.devices.length > 0) {
    const states = await Promise.all(
      store.devices.map((d) => probeDeviceReachable(d.host, d.port, 400)),
    );
    console.log('已保存的 RDK / Linux 设备：');
    store.devices.forEach((d, i) => {
      const mark = store.defaultDeviceId === d.deviceId ? `${C.green}*${C.reset}` : ' ';
      const statusBadge = states[i]
        ? `${C.green}● 在线${C.reset}`
        : `${C.dim}○ 离线${C.reset}`;
      console.log(
        `  ${mark} [${i + 1}] ${statusBadge} ${d.deviceId.padEnd(16)} ${formatDeviceMask(d)}`,
      );
    });
  } else if (active.device) {
    const online = await probeDeviceReachable(active.device.host, active.device.port, 400);
    const badge = online ? `${C.green}● 在线${C.reset}` : `${C.dim}○ 离线${C.reset}`;
    console.log(`当前来自环境变量：${badge} ${formatDeviceMask(active.device)}`);
  } else {
    console.log(`${C.dim}尚未连接任何板卡（无需手动 export，直接在此添加即可）。${C.reset}`);
  }

  console.log('\n请选择操作：');
  console.log('  [1] 添加并连接新设备（填 IP / 用户名 / 掩码密码 + 实时 SSH 验证）');
  console.log('  [2] 扫描局域网 RDK 设备（/24 SSH 22 端口扫描）');
  if (store.devices.length > 1) console.log('  [3] 切换默认设备');
  if (store.devices.length > 0) console.log('  [4] 测试当前设备连通性');
  if (store.devices.length > 0) console.log('  [5] 删除已保存设备');
  console.log('  [0] 返回对话');

  const choice = (await askLine('\n选择 [0-5] (默认 1): ')).trim() || '1';
  if (choice === '0') return false;

  let prefilledHost = '';
  if (choice === '2') {
    const subnetIn = (await askLine('扫描网段（留空自动探测本机网段 + 192.168.127）: ')).trim();
    process.stdout.write(`${C.dim}正在扫描局域网 SSH 设备...${C.reset}`);
    const ips = await scanLanForSshDevices(subnetIn || undefined);
    console.log(` 发现 ${ips.length} 台。`);
    if (ips.length === 0) {
      console.log(`${C.yellow}未发现开放 22 端口的设备，请确认板卡供电与网线/USB 网络连接。${C.reset}`);
      return false;
    }
    ips.forEach((ip, idx) => console.log(`  [${idx + 1}] ${ip}`));
    const pick = (await askLine(`选择要连接的设备序号 [1-${ips.length}] (留空返回): `)).trim();
    if (!pick) return false;
    const pIdx = Number(pick) - 1;
    if (!Number.isInteger(pIdx) || pIdx < 0 || pIdx >= ips.length) {
      console.log(`${C.red}无效序号。${C.reset}`);
      return false;
    }
    prefilledHost = ips[pIdx];
  }

  if (choice === '1' || prefilledHost) {
    const host =
      prefilledHost ||
      (await askLine('设备 IP 或主机名 (例如 192.168.127.10): ')).trim();
    if (!host) {
      console.log(`${C.yellow}未输入 IP，已取消。${C.reset}`);
      return false;
    }
    const defaultId = `rdk-${host.replace(/[^a-zA-Z0-9]+/g, '-')}`;
    const deviceId = (await askLine(`设备别名 (默认 "${defaultId}"): `)).trim() || defaultId;
    const user = (await askLine('SSH 用户名 (默认 "root"): ')).trim() || 'root';
    const portRaw = (await askLine('SSH 端口 (默认 22): ')).trim() || '22';
    const port = Number(portRaw) || 22;

    console.log('认证方式：[1] 密码（掩码输入，安全存入 0600 密钥库）  [2] SSH 私钥路径');
    const authMode = (await askLine('选择 [1-2] (默认 1): ')).trim() || '1';

    let password: string | undefined;
    let privateKeyPath: string | undefined;
    if (authMode === '2') {
      privateKeyPath = (await askLine('私钥文件路径 (例如 ~/.ssh/id_ed25519): ')).trim();
    } else {
      const pw = await readSecretMasked('SSH 密码（掩码隐藏，Ctrl+C 取消）：');
      if (pw === null) {
        console.log(`${C.yellow}已取消设备添加，返回 Moss 对话。${C.reset}`);
        return false;
      }
      password = pw;
    }

    process.stdout.write(`${C.dim}正在通过 SSH 验证 ${user}@${host}:${port}...${C.reset}`);
    const probe = await testDeviceSsh(host, port, user, password, privateKeyPath);
    if (probe.ok) {
      console.log(
        `\n${C.green}✅ 连接成功！${C.reset} 板型: ${probe.model} | 固件: ${probe.firmware ?? 'N/A'}${probe.temp ? ` | CPU 温度: ${probe.temp}` : ''}`,
      );
    } else {
      console.log(`\n${C.red}❌ SSH 验证失败：${probe.error}${C.reset}`);
      const force = (await askLine('仍要保存该设备配置吗？[y/N]: ')).trim().toLowerCase();
      if (force !== 'y' && force !== 'yes') return false;
    }

    const saved: SavedDevice = {
      deviceId,
      host,
      port,
      user,
      kind: probe.model && /rdk|horizon|d-robotics/i.test(probe.model) ? 'rdk' : 'rdk',
      auth:
        authMode === '2'
          ? { method: 'private-key', privateKeyPath }
          : { method: 'password', passwordEnv: normalizeDeviceSecretKey(deviceId) },
    };
    upsertSavedDevice(saved, password, true);
    console.log(`${C.green}✅ 已保存设备 "${deviceId}" 并设为默认（密码已加密权限落盘至 ~/.re_moss/secrets.env）。${C.reset}`);
    return true;
  }

  if (choice === '3' && store.devices.length > 0) {
    const pick = (await askLine(`输入要切换的序号 [1-${store.devices.length}] 或设备别名: `)).trim();
    const idx = Number(pick) - 1;
    const targetId =
      Number.isInteger(idx) && idx >= 0 && idx < store.devices.length
        ? store.devices[idx].deviceId
        : pick;
    const switched = switchSavedDevice(targetId);
    console.log(`${C.green}✅ 已切换默认设备为 "${switched.deviceId}" (${switched.user}@${switched.host})。${C.reset}`);
    return true;
  }

  if (choice === '4' && active.device) {
    process.stdout.write(`${C.dim}正在测试 ${active.device.user}@${active.device.host}...${C.reset}`);
    const res = await testDeviceSsh(
      active.device.host,
      active.device.port,
      active.device.user,
      active.password,
      active.device.auth.privateKeyPath,
    );
    if (res.ok) {
      console.log(
        `\n${C.green}✅ 在线正常！${C.reset} ${res.model} | 固件 ${res.firmware ?? 'N/A'}${res.temp ? ` | CPU ${res.temp}` : ''}`,
      );
    } else {
      console.log(`\n${C.red}❌ 连接失败：${res.error}${C.reset}`);
    }
    return false;
  }

  if (choice === '5' && store.devices.length > 0) {
    const pick = (await askLine(`输入要删除的序号 [1-${store.devices.length}] 或设备别名: `)).trim();
    const idx = Number(pick) - 1;
    const targetId =
      Number.isInteger(idx) && idx >= 0 && idx < store.devices.length
        ? store.devices[idx].deviceId
        : pick;
    removeSavedDevice(targetId);
    console.log(`${C.green}✅ 已删除设备 "${targetId}" 及其本地密码。${C.reset}`);
    return true;
  }

  return false;
}

async function runModelInteractiveMenu(currentProfile: ModelProfile | null): Promise<boolean> {
  const rl = readline.createInterface({ input, output });
  try {
    const store = loadModelsStore();
    console.log(`\n${C.bold}${C.cyan}=== Moss 模型与 API 配置 (/model) ===${C.reset}`);
    if (store.profiles.length > 0) {
      console.log('已保存的模型配置：');
      store.profiles.forEach((p, i) => {
        const mark = store.defaultProfile === p.name ? `${C.green}*${C.reset}` : ' ';
        const { apiKey } = resolveApiKey(p.auth);
        console.log(
          `  ${mark} [${i + 1}] ${p.name.padEnd(16)} ${p.model.padEnd(24)} (${p.resolvedProtocol ?? p.protocol}) key=${maskSecret(apiKey)}`,
        );
      });
    } else {
      console.log(`${C.dim}尚未配置模型。${C.reset}`);
    }

    console.log('\n请选择操作：');
    console.log('  [a] 新增 / 配置模型（选预设、填 Base URL、掩码填 API Key、选模型 + 探活）');
    if (currentProfile) {
      console.log(`  [m] 在当前网关快速切换模型 ID（当前: ${currentProfile.model}）`);
    }
    if (store.profiles.length > 1) {
      console.log(`  [1-${store.profiles.length}] 输入序号直接切换已保存的模型配置`);
    }
    console.log('  [0] 返回对话');

    const ans = (await rl.question('\n选择 (默认 a): ')).trim() || 'a';
    if (ans === '0') return false;

    if (ans.toLowerCase() === 'a') {
      rl.close();
      const created = await runModelWizard();
      return Boolean(created);
    }

    if (ans.toLowerCase() === 'm' && currentProfile) {
      const { apiKey } = resolveApiKey(currentProfile.auth);
      process.stdout.write(`${C.dim}正在从当前网关拉取可用模型列表...${C.reset}`);
      const models = await fetchAvailableModels(currentProfile.baseUrl, apiKey, currentProfile);
      if (models.length > 0) {
        console.log(` 找到 ${models.length} 个（展示前 16 个）：`);
        console.log(`  ${models.slice(0, 16).join(', ')}`);
      } else {
        console.log(' 未返回列表，请直接输入模型 ID。');
      }
      const nextModel = (await rl.question(`新模型 ID (当前 ${currentProfile.model}): `)).trim();
      if (!nextModel) return false;
      upsertModelProfile(
        {
          ...currentProfile,
          model: nextModel,
          updatedAt: new Date().toISOString(),
        },
        true,
      );
      console.log(`${C.green}✅ 已切换模型为 "${nextModel}"，正在热重载 Moss 引擎...${C.reset}`);
      return true;
    }

    const idx = Number(ans) - 1;
    if (Number.isInteger(idx) && idx >= 0 && idx < store.profiles.length) {
      const picked = store.profiles[idx];
      setDefaultProfile(picked.name);
      console.log(`${C.green}✅ 已切换到配置 "${picked.name}" (${picked.model})，正在热重载 Moss 引擎...${C.reset}`);
      return true;
    }

    return false;
  } finally {
    try {
      rl.close();
    } catch {}
  }
}

async function runPermissionsInteractiveMenu(current: PermissionMode): Promise<PermissionMode | null> {
  const rl = readline.createInterface({ input, output });
  try {
    console.log(`\n${C.bold}${C.cyan}=== Moss 权限设置 (/permissions) ===${C.reset}`);
    const mark = (m: PermissionMode) => (m === current ? ` ${C.green}✓ 当前${C.reset}` : '');
    console.log(`  [1] ${C.bold}Turbo${C.reset}  — 全自动执行所有本地与板端工具，无弹窗打断（默认）${mark('turbo')}`);
    console.log(`  [2] ${C.bold}Auto${C.reset}   — 只读自动放行，变更类首次确认后本会话自动放行${mark('auto')}`);
    console.log(`  [3] ${C.bold}Review${C.reset} — 每次写入与命令执行都需要人工确认${mark('review')}`);
    console.log('  [0] 取消返回');

    const pick = (await rl.question('\n选择权限模式 [1-3] (0 取消): ')).trim();
    if (pick === '1' || pick.toLowerCase() === 'turbo') {
      saveMossSettings({ permissionMode: 'turbo' });
      console.log(`${C.green}✅ 已切换为 Turbo 全自动模式。${C.reset}`);
      return 'turbo';
    }
    if (pick === '2' || pick.toLowerCase() === 'auto') {
      saveMossSettings({ permissionMode: 'auto' });
      console.log(`${C.green}✅ 已切换为 Auto 模式。${C.reset}`);
      return 'auto';
    }
    if (pick === '3' || pick.toLowerCase() === 'review') {
      saveMossSettings({ permissionMode: 'review' });
      console.log(`${C.green}✅ 已切换为 Review 逐次确认模式。${C.reset}`);
      return 'review';
    }
    return null;
  } finally {
    rl.close();
  }
}

export interface MossTuiOptions {
  profileName?: string;
  modelOverride?: string;
  baseUrlOverride?: string;
  protocolOverride?: 'auto' | 'responses' | 'chat_completions';
  reasoningOverride?: 'low' | 'medium' | 'high';
  useChatGptAuth?: boolean;
  autoApproveDevice?: boolean;
  cwd?: string;
}

export async function runMossTui(opts: MossTuiOptions): Promise<number> {
  const cwd = opts.cwd || process.cwd();
  const engine = new MossEngineClient();
  const history: string[] = [];
  const sessionApprovedKeys = new Set<string>();
  const initialSettings = loadMossSettings();
  let permissionMode: PermissionMode = initialSettings.permissionMode;
  let toolDisplayMode: ToolDisplayMode = initialSettings.toolDisplay ?? 'compact';

  let activeProfile: ModelProfile | null = opts.useChatGptAuth
    ? null
    : resolveActiveProfile({
        profileName: opts.profileName,
        modelOverride: opts.modelOverride,
        baseUrlOverride: opts.baseUrlOverride,
        protocolOverride: opts.protocolOverride,
        reasoningOverride: opts.reasoningOverride,
      });

  let activeBoardLabel = '';
  let deviceOnline = false;
  let lastKnownOnline: boolean | null = null;
  let lastKnownDeviceHost = '';
  let usbDiscoveryNotified = false;
  let pendingDeviceNotice: string | null = null;
  let deviceWatchTimer: NodeJS.Timeout | null = null;
  let lastTokens = 0;
  let busy = false;
  let planMode = false;
  let lastUserMessage = '';
  let currentAssistantText = '';
  let lastAssistantMessage = '';
  const mdStream = new StreamMarkdownRenderer((chunk) => output.write(chunk));

  const updateWindowTitle = () => {
    if (!output.isTTY) return;
    const dev = getActiveDeviceSummary();
    if (dev.device && deviceOnline) {
      output.write(`\x1b]0;Moss · ● ${dev.device.host}\x07`);
    } else {
      output.write('\x1b]0;Moss — RDK Robotics Agent\x07');
    }
  };

  const refreshDeviceStatus = async (recordTransition = false): Promise<boolean> => {
    const dev = getActiveDeviceSummary();
    if (!dev.device) {
      deviceOnline = false;
      activeBoardLabel = '';
      lastKnownOnline = false;
      lastKnownDeviceHost = '';
      // Auto-discover default RDK USB direct connection (192.168.127.10) when no device is saved yet
      const usbFound = await probeDeviceReachable('192.168.127.10', 22, 450);
      if (usbFound && !usbDiscoveryNotified) {
        usbDiscoveryNotified = true;
        if (recordTransition) {
          pendingDeviceNotice = `  ${C.cyan}💡${C.reset} ${C.dim}检测到 USB 直连 RDK 设备 (192.168.127.10)，输入 /device 一键连接${C.reset}`;
        }
      } else if (!usbFound) {
        usbDiscoveryNotified = false;
      }
      updateWindowTitle();
      return false;
    }
    const hostKey = `${dev.device.user}@${dev.device.host}:${dev.device.port}`;
    const online = await probeDeviceReachable(dev.device.host, dev.device.port, 500);
    if (
      recordTransition &&
      lastKnownOnline !== null &&
      lastKnownDeviceHost === hostKey &&
      online !== lastKnownOnline
    ) {
      pendingDeviceNotice = online
        ? `  ${C.green}●${C.reset} ${C.dim}设备已上线：${dev.device.user}@${dev.device.host}${C.reset}`
        : `  ${C.dim}○ 设备已断开：${dev.device.user}@${dev.device.host}${C.reset}`;
    }
    deviceOnline = online;
    if (!online) activeBoardLabel = '';
    lastKnownOnline = online;
    lastKnownDeviceHost = hostKey;
    updateWindowTitle();
    return online;
  };
  let spinnerTimer: NodeJS.Timeout | null = null;
  let spinnerLabel = '';
  let footerVisibleLines = 0; // 0 = hidden, 1 = spinner only, 2 = spinner + live input bar
  const spinnerFrames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let spinnerIdx = 0;

  // Mid-turn live input state (allows typing & steering while Moss is executing!)
  let liveInputActive = false;
  let liveDraft = '';
  let liveCursor = 0;
  let liveInputWasRaw = false;
  const queuedMessages: string[] = [];
  let carryOverDraft = '';

  const clearFooter = () => {
    if (!output.isTTY || footerVisibleLines === 0) return;
    if (footerVisibleLines === 2) {
      output.write('\r\x1b[2K\x1b[1A\r\x1b[2K');
    } else {
      output.write('\r\x1b[2K');
    }
    footerVisibleLines = 0;
  };

  const stopSpinner = () => {
    if (spinnerTimer) {
      clearInterval(spinnerTimer);
      spinnerTimer = null;
    }
    clearFooter();
  };

  const renderSpinnerFrame = () => {
    if (!output.isTTY) return;
    clearFooter();
    const cols = Math.max(50, output.columns || 90);
    const f = spinnerFrames[spinnerIdx++ % spinnerFrames.length];
    const hint = liveInputActive ? '  (直接输入实时插话 · Esc 中断)' : '';
    const hintWidth = stringDisplayWidth(hint);
    const labelBudget = Math.max(16, cols - 4 - hintWidth);
    const safeLabel = truncateVisual(spinnerLabel, labelBudget);
    output.write(`${C.cyan}${f}${C.reset} ${C.dim}${safeLabel}${hint}${C.reset}`);

    if (liveInputActive) {
      const promptPrefix = `${C.dim}moss ❯ ${C.reset}`;
      const promptWidth = 7;
      const chars = Array.from(liveDraft);
      const maxDraftCols = Math.max(16, cols - promptWidth - 2);
      const displayDraft = truncateVisual(liveDraft, maxDraftCols);
      output.write(`\n${promptPrefix}${displayDraft}`);
      const beforeCursor = chars.slice(0, liveCursor).join('');
      const cursorCol = Math.min(cols, promptWidth + stringDisplayWidth(beforeCursor) + 1);
      output.write(`\x1b[${cursorCol}G`);
      footerVisibleLines = 2;
    } else {
      footerVisibleLines = 1;
    }
  };

  const startSpinner = (label: string) => {
    spinnerLabel = label;
    if (!output.isTTY) return;
    if (spinnerTimer) {
      renderSpinnerFrame();
      return;
    }
    spinnerIdx = 0;
    renderSpinnerFrame();
    spinnerTimer = setInterval(renderSpinnerFrame, 90);
  };

  const printBtwCard = (question: string, answer: string, latencyMs: number, isError = false) => {
    const cols = Math.max(54, Math.min(84, (output.columns || 80) - 4));
    const title = isError
      ? ` /btw 旁路失败 `
      : ` /btw 旁路快答 (${(latencyMs / 1000).toFixed(1)}s) `;
    const barLen = Math.max(4, cols - 2 - stringDisplayWidth(title));
    console.log(`\n${C.dim}╭─${C.cyan}${title}${C.dim}${'─'.repeat(barLen)}${C.reset}`);
    console.log(`${C.dim}│ Q: ${truncateVisual(question, cols - 6)}${C.reset}`);
    const bodyLines = answer.replace(/\r\n/g, '\n').split('\n');
    for (const ln of bodyLines) {
      if (isError) {
        console.log(`${C.dim}│${C.reset} ${C.red}${ln}${C.reset}`);
      } else {
        console.log(`${C.dim}│${C.reset} ${ln}`);
      }
    }
    console.log(`${C.dim}╰${'─'.repeat(cols)}${C.reset}`);
  };

  const buildBtwContextSnippet = (): string | undefined => {
    const parts: string[] = [];
    if (lastUserMessage) {
      parts.push(`用户上一问：${lastUserMessage.slice(0, 220)}`);
    }
    if (lastAssistantMessage) {
      parts.push(`Moss 上一答：${lastAssistantMessage.slice(0, 380)}`);
    }
    return parts.length > 0 ? parts.join('\n') : undefined;
  };

  const runBtwQuery = async (question: string, duringBusy: boolean) => {
    if (!activeProfile) {
      const msg = '尚未配置模型，无法使用 /btw（请先运行 /model）。';
      if (duringBusy) {
        clearFooter();
        printBtwCard(question, msg, 0, true);
        if (spinnerTimer) renderSpinnerFrame();
      } else {
        console.log(`${C.yellow}${msg}${C.reset}\n`);
      }
      return;
    }

    if (!duringBusy) {
      startSpinner('Moss /btw 快答中...');
    }
    const res = await askBtwSideQuestion({
      profile: activeProfile,
      question,
      recentContext: buildBtwContextSnippet(),
    });
    if (duringBusy) {
      clearFooter();
      if (mdStream.hasEmitted) mdStream.finish();
      if (res.ok) {
        printBtwCard(question, res.answer, res.latencyMs, false);
      } else {
        printBtwCard(question, res.error || '未知错误', res.latencyMs, true);
      }
      if (busy && spinnerTimer) renderSpinnerFrame();
    } else {
      stopSpinner();
      if (res.ok) {
        printBtwCard(question, res.answer, res.latencyMs, false);
      } else {
        printBtwCard(question, res.error || '未知错误', res.latencyMs, true);
      }
      console.log('');
    }
  };

  const submitLiveSteer = (rawMsg: string) => {
    const msg = rawMsg.trim();
    if (!msg) return;
    liveDraft = '';
    liveCursor = 0;

    // Support `/btw <question>` concurrently WITHOUT interrupting or steering the active turn!
    if (/^\/btw(?:\s+|$)/i.test(msg)) {
      const q = msg.replace(/^\/btw\s*/i, '').trim();
      clearFooter();
      if (mdStream.hasEmitted) mdStream.finish();
      if (!q) {
        console.log(`  ${C.yellow}用法：/btw <你的顺带问题>${C.reset}`);
        if (spinnerTimer) renderSpinnerFrame();
        return;
      }
      console.log(`  ${C.dim}↳ /btw 旁路提问：${q}（主任务继续运行）${C.reset}`);
      if (spinnerTimer) renderSpinnerFrame();
      void runBtwQuery(q, true);
      return;
    }

    if (history[history.length - 1] !== msg) {
      history.push(msg);
    }
    clearFooter();
    if (mdStream.hasEmitted) {
      mdStream.finish();
    }
    console.log(`  ${C.cyan}↳ 插话：${C.reset}${msg}`);
    startSpinner('Moss 已收到插话，正在调整方向...');
    void engine.steerTurn(msg).then((accepted) => {
      if (!accepted) {
        queuedMessages.push(msg);
      }
    });
  };

  const onBusyKeyData = (buf: Buffer) => {
    if (!liveInputActive) return;
    const str = buf.toString('utf8');
    const chars = Array.from(liveDraft);

    if (str === '\u0003') {
      stopSpinner();
      if (mdStream.hasEmitted) mdStream.finish();
      console.log(`${C.yellow}正在中断当前任务...${C.reset}`);
      void engine.interruptTurn();
      return;
    }

    if (str === '\x1b') {
      if (liveDraft.length > 0) {
        liveDraft = '';
        liveCursor = 0;
        if (spinnerTimer) renderSpinnerFrame();
      } else {
        stopSpinner();
        if (mdStream.hasEmitted) mdStream.finish();
        console.log(`${C.yellow}正在中断当前任务...${C.reset}`);
        void engine.interruptTurn();
      }
      return;
    }

    if (str === '\r' || str === '\n') {
      if (liveDraft.trim()) {
        submitLiveSteer(liveDraft);
      }
      return;
    }

    if (str === '\u007f' || str === '\b') {
      if (liveCursor > 0) {
        chars.splice(liveCursor - 1, 1);
        liveCursor--;
        liveDraft = chars.join('');
        if (spinnerTimer) renderSpinnerFrame();
      }
      return;
    }

    if (str === '\x1b[D') {
      if (liveCursor > 0) {
        liveCursor--;
        if (spinnerTimer) renderSpinnerFrame();
      }
      return;
    }
    if (str === '\x1b[C') {
      if (liveCursor < chars.length) {
        liveCursor++;
        if (spinnerTimer) renderSpinnerFrame();
      }
      return;
    }
    if (str === '\u0001' || str === '\x1b[H') {
      liveCursor = 0;
      if (spinnerTimer) renderSpinnerFrame();
      return;
    }
    if (str === '\u0005' || str === '\x1b[F') {
      liveCursor = chars.length;
      if (spinnerTimer) renderSpinnerFrame();
      return;
    }
    if (str === '\u0015') {
      liveDraft = '';
      liveCursor = 0;
      if (spinnerTimer) renderSpinnerFrame();
      return;
    }

    // Ignore other escape sequences (arrow up/down, mouse, etc.)
    if (str.startsWith('\x1b')) return;

    const trailingEnter = str.endsWith('\r') || str.endsWith('\n');
    const body = str.replace(/[\r\n]+$/, '');
    const cleaned = body.replace(/[\x00-\x1f\x7f]/g, '');
    if (cleaned) {
      const insert = Array.from(cleaned);
      chars.splice(liveCursor, 0, ...insert);
      liveCursor += insert.length;
      liveDraft = chars.join('');
    }
    if (trailingEnter && liveDraft.trim()) {
      submitLiveSteer(liveDraft);
      return;
    }
    if (spinnerTimer) renderSpinnerFrame();
  };

  const startBusyLiveInput = () => {
    if (!input.isTTY || !output.isTTY || liveInputActive) return;
    liveDraft = '';
    liveCursor = 0;
    liveInputActive = true;
    liveInputWasRaw = Boolean(input.isRaw);
    input.setRawMode(true);
    input.resume();
    input.on('data', onBusyKeyData);
  };

  const stopBusyLiveInput = (preserveDraft: boolean) => {
    if (!liveInputActive) return;
    if (preserveDraft && liveDraft) {
      carryOverDraft = liveDraft;
    }
    liveDraft = '';
    liveCursor = 0;
    liveInputActive = false;
    input.off('data', onBusyKeyData);
    if (input.isTTY) {
      input.setRawMode(liveInputWasRaw);
      input.pause();
    }
  };

  const presenter = new ToolActivityPresenter(toolDisplayMode, {
    onPrintLine: (line) => {
      stopSpinner();
      console.log(line);
    },
    onSpinnerText: (text) => {
      startSpinner(text);
    },
    getColumns: () => output.columns || 90,
  });

  const printBanner = () => {
    const dev = getActiveDeviceSummary();
    const modelLabel = activeProfile
      ? `${activeProfile.model} (${activeProfile.name})`
      : opts.useChatGptAuth
        ? 'account-default'
        : `${C.yellow}未配置 — 输入 /model 设置${C.reset}`;
    const devicePlain =
      dev.device && deviceOnline
        ? `● ${dev.device.user}@${dev.device.host}${activeBoardLabel ? ` · ${activeBoardLabel}` : ' (在线)'}`
        : usbDiscoveryNotified
          ? '○ 未连接 — 检测到 192.168.127.10，输入 /device 连接'
          : '○ 未连接 — 输入 /device 连接板卡';
    const deviceLabel =
      dev.device && deviceOnline
        ? `${C.green}●${C.reset} ${dev.device.user}@${dev.device.host}${activeBoardLabel ? ` · ${activeBoardLabel}` : ` ${C.green}(在线)${C.reset}`}`
        : usbDiscoveryNotified
          ? `${C.yellow}○${C.reset} ${C.dim}未连接 — 检测到 192.168.127.10，输入 /device 连接${C.reset}`
          : `${C.dim}○ 未连接 — 输入 /device 连接板卡${C.reset}`;

    const width = 68;
    const hr = '─'.repeat(width);
    const boxLine = (plainText: string, styledText: string) => {
      const pad = Math.max(0, width - 2 - stringDisplayWidth(plainText));
      return `${C.cyan}│${C.reset} ${styledText}${' '.repeat(pad)} ${C.cyan}│${C.reset}`;
    };

    console.log(`\n${C.cyan}╭${hr}╮${C.reset}`);
    console.log(
      boxLine(
        `>_ MOSS  v${MOSS_VERSION}  ·  RDK Robotics Agent`,
        `${C.bold}${C.cyan}>_ MOSS${C.reset}  ${C.dim}v${MOSS_VERSION}  ·  RDK Robotics Agent${C.reset}`,
      ),
    );
    console.log(
      boxLine(
        `Model : ${activeProfile ? `${activeProfile.model} (${activeProfile.name})` : opts.useChatGptAuth ? 'account-default' : '未配置 — 输入 /model 设置'}`,
        `${C.dim}Model :${C.reset} ${modelLabel}`,
      ),
    );
    console.log(boxLine(`Device: ${devicePlain}`, `${C.dim}Device:${C.reset} ${deviceLabel}`));
    const permsText = planMode
      ? 'Plan 只读规划模式 (/plan 退出)'
      : `${formatPermissionMode(permissionMode)}  (/permissions 切换)`;
    const permsPlain = `Perms : ● ${permsText}`;
    const permsStyled = planMode
      ? `${C.dim}Perms :${C.reset} ${C.cyan}● Plan 只读规划模式${C.reset}  ${C.dim}(/plan 退出)${C.reset}`
      : `${C.dim}Perms :${C.reset} ${permissionMode === 'turbo' ? `${C.green}● ${formatPermissionMode(permissionMode)}${C.reset}` : `${C.yellow}● ${formatPermissionMode(permissionMode)}${C.reset}`}  ${C.dim}(/permissions 切换)${C.reset}`;
    console.log(boxLine(permsPlain, permsStyled));
    console.log(`${C.cyan}╰${hr}╯${C.reset}`);
    console.log(`${C.dim}输入 / 弹出命令提示 (/btw /plan /compact /undo /resume /model /device /help)${C.reset}\n`);
  };

  const bootEngine = async () => {
    activeProfile = opts.useChatGptAuth
      ? null
      : resolveActiveProfile({
          profileName: opts.profileName,
          modelOverride: opts.modelOverride,
          baseUrlOverride: opts.baseUrlOverride,
          protocolOverride: opts.protocolOverride,
          reasoningOverride: opts.reasoningOverride,
        });

    if (!opts.useChatGptAuth && !activeProfile) {
      return;
    }

    startSpinner('正在启动 Moss 引擎与 RDK MCP 工具层...');
    try {
      await engine.start({
        profile: activeProfile,
        useChatGptAuth: opts.useChatGptAuth,
        permissionMode,
        autoApproveDevice: opts.autoApproveDevice || permissionMode === 'turbo',
        cwd,
      });
      stopSpinner();
    } catch (err) {
      stopSpinner();
      const msg = (err instanceof Error ? err.message : String(err)).replace(/codex/gi, 'Moss');
      console.error(`${C.red}Moss 引擎启动失败：${msg}${C.reset}`);
      console.log(`${C.dim}请输入 /model 检查模型与 API Key 配置。${C.reset}\n`);
    }
  };

  // Wire engine events
  let turnDoneResolver: (() => void) | null = null;

  engine.on('delta', (text: string) => {
    presenter.flushInspectBatch();
    stopSpinner();
    currentAssistantText += text;
    mdStream.push(text);
  });

  engine.on('tool', (ev: ToolEvent) => {
    if (mdStream.hasEmitted) {
      mdStream.finish();
    }
    presenter.handleEvent(ev);
  });

  engine.on('approval', async (req: ApprovalRequestEvent) => {
    if (planMode) {
      engine.respondApproval(req.rpcId, req.method, 'deny');
      clearFooter();
      console.log(`  ${C.cyan}⊘ Plan 只读模式已拦截变更操作 [${req.title}]（输入 /plan 退出后可执行）${C.reset}`);
      if (busy && spinnerTimer) renderSpinnerFrame();
      return;
    }

    const approvalKey = `${req.method}:${req.title}:${req.detail.split('\n')[0].slice(0, 60)}`;
    const serverKey = `${req.method}:${req.title}`;
    // In Turbo mode or once session-approved with `a`, auto-approve silently without interrupting
    if (
      permissionMode === 'turbo' ||
      sessionApprovedKeys.has('*') ||
      sessionApprovedKeys.has(serverKey) ||
      sessionApprovedKeys.has(approvalKey)
    ) {
      engine.respondApproval(req.rpcId, req.method, 'session');
      return;
    }

    presenter.flushInspectBatch();
    stopSpinner();
    stopBusyLiveInput(false);
    if (mdStream.hasEmitted) {
      mdStream.finish();
    }
    console.log(`\n${C.yellow}${C.bold}⚠ Moss 请求操作确认 [${req.title}]${C.reset}`);
    console.log(`  ${req.detail}`);
    const rl = readline.createInterface({ input, output });
    try {
      const ans = (await rl.question('  允许执行？[y=允许本次 / a=本会话放行同类 / t=切到Turbo全自动 / n=拒绝] (默认 y): '))
        .trim()
        .toLowerCase();
      if (ans === 'n' || ans === 'no') {
        engine.respondApproval(req.rpcId, req.method, 'deny');
        console.log(`  ${C.red}已拒绝。${C.reset}`);
      } else if (ans === 't' || ans === 'turbo') {
        permissionMode = 'turbo';
        saveMossSettings({ permissionMode: 'turbo' });
        sessionApprovedKeys.add('*');
        engine.respondApproval(req.rpcId, req.method, 'session');
        console.log(`  ${C.green}⚡ 已切换为 Turbo 全自动模式（后续不再询问）。${C.reset}`);
      } else if (ans === 'a' || ans === 'always') {
        sessionApprovedKeys.add(serverKey);
        sessionApprovedKeys.add(approvalKey);
        engine.respondApproval(req.rpcId, req.method, 'session');
        console.log(`  ${C.green}✓ 已本会话自动放行 [${req.title}]，不再重复询问。${C.reset}`);
      } else {
        engine.respondApproval(req.rpcId, req.method, 'allow');
        console.log(`  ${C.green}✓ 已允许本次。${C.reset}`);
      }
      if (busy) startBusyLiveInput();
      startSpinner('Moss 继续执行中...');
    } finally {
      rl.close();
    }
  });

  engine.on('tokens', (total: number) => {
    lastTokens = total;
  });

  engine.on('turnCompleted', (info: { status: string; error: string | null }) => {
    presenter.flushInspectBatch();
    presenter.resetTurn();
    stopSpinner();
    stopBusyLiveInput(true);
    if (currentAssistantText.trim()) {
      lastAssistantMessage = currentAssistantText.trim();
    }
    currentAssistantText = '';
    if (mdStream.hasEmitted) {
      mdStream.finish();
    } else {
      mdStream.reset();
    }
    if (info.error) {
      console.log(`${C.red}✖ ${info.error.replace(/codex/gi, 'Moss')}${C.reset}`);
    }
    if (lastTokens > 0) {
      console.log(`${C.dim}  (tokens: ${lastTokens.toLocaleString()})${C.reset}`);
    }
    console.log('');
    busy = false;
    const r = turnDoneResolver;
    turnDoneResolver = null;
    r?.();
  });

  // Interrupt turn on Ctrl+C while busy
  const onSigInt = () => {
    if (busy) {
      stopSpinner();
      console.log(`\n${C.yellow}正在中断当前任务...${C.reset}`);
      void engine.interruptTurn();
    }
  };
  process.on('SIGINT', onSigInt);

  try {
    await refreshDeviceStatus(false);
    printBanner();

    // Lightweight background watcher: detects board plug-in / unplug without disturbing typing
    deviceWatchTimer = setInterval(() => {
      if (!busy) {
        void refreshDeviceStatus(true);
      }
    }, 5000);
    deviceWatchTimer.unref();

    // First-time onboarding: if no model configured yet, offer instant /model setup right inside Moss!
    if (!opts.useChatGptAuth && !activeProfile && input.isTTY) {
      console.log(`${C.yellow}首次使用 Moss：先用 30 秒配置你的大模型（Base URL + API Key + Model）${C.reset}`);
      const created = await runModelWizard();
      if (created) {
        activeProfile = created;
      }
    }

    await bootEngine();

    // Main REPL loop
    for (;;) {
      if (pendingDeviceNotice) {
        console.log(pendingDeviceNotice);
        pendingDeviceNotice = null;
      }
      const promptStr = planMode
        ? `${C.cyan}[plan]${C.reset} ${C.bold}${C.cyan}moss${C.reset}${C.dim} ❯ ${C.reset}`
        : `${C.bold}${C.cyan}moss${C.reset}${C.dim} ❯ ${C.reset}`;
      let rawLine: string | null;
      if (queuedMessages.length > 0) {
        rawLine = queuedMessages.shift()!;
        console.log(`${promptStr}${rawLine}`);
      } else {
        const initDraft = carryOverDraft;
        carryOverDraft = '';
        rawLine = await readPromptWithSlashMenu(promptStr, history, initDraft);
      }
      if (rawLine === null) {
        console.log(`${C.dim}再见！${C.reset}`);
        break;
      }
      const line = rawLine.trim();
      if (!line) continue;

      if (history[history.length - 1] !== line) {
        history.push(line);
      }

      // Handle slash commands locally (never sent to LLM, never crash the Moss session!)
      if (line.startsWith('/')) {
        const [cmd, ...rest] = line.split(/\s+/);
        const lower = cmd.toLowerCase();

        if (lower === '/exit' || lower === '/quit') {
          console.log(`${C.dim}正在退出 Moss...${C.reset}`);
          break;
        }

        try {
          if (lower === '/help') {
          console.log(`\n${C.bold}${C.cyan}Moss 斜杠命令：${C.reset}`);
          for (const s of SLASH_COMMANDS) {
            console.log(`  ${C.cyan}${s.cmd.padEnd(14)}${C.reset} ${s.desc}`);
          }
          console.log(`${C.dim}\n提示：输入 / 弹出命令提示；执行中可直接打字回车插话、敲 /btw 旁路快问、或按 Esc 中断。${C.reset}\n`);
          continue;
        }

        if (lower === '/btw') {
          let q = rest.join(' ').trim();
          if (!q) {
            q = (await askLine('顺带问 Moss 什么（不影响主上下文，输入 0 取消）：')).trim();
            if (!q || q === '0') continue;
          }
          await runBtwQuery(q, false);
          continue;
        }

        if (lower === '/plan') {
          const arg = rest[0]?.toLowerCase();
          if (arg === 'on') planMode = true;
          else if (arg === 'off') planMode = false;
          else planMode = !planMode;
          console.log(
            planMode
              ? `${C.cyan}📋 已开启 Plan 只读规划模式：Moss 只做只读探查与方案设计，不会改文件或动板卡（再次输入 /plan 退出）。${C.reset}\n`
              : `${C.green}⚡ 已退出 Plan 模式，恢复正常执行（当前权限：${formatPermissionMode(permissionMode)}）。${C.reset}\n`,
          );
          continue;
        }

        if (lower === '/compact') {
          if (!engine.isRunning) {
            console.log(`${C.yellow}Moss 引擎未启动，请先运行 /model。${C.reset}\n`);
            continue;
          }
          busy = true;
          currentAssistantText = '';
          mdStream.reset();
          presenter.resetTurn();
          startSpinner('Moss 正在压缩当前对话上下文...');
          await new Promise<void>((res) => {
            turnDoneResolver = res;
            engine.compactThread().catch((err) => {
              stopSpinner();
              console.log(
                `${C.yellow}⚠️  上下文压缩未完成：${err instanceof Error ? err.message : String(err)}${C.reset}\n`,
              );
              busy = false;
              turnDoneResolver = null;
              res();
            });
          });
          console.log(`${C.green}✅ 上下文压缩完成，可继续当前任务。${C.reset}\n`);
          continue;
        }

        if (lower === '/undo') {
          if (!engine.isRunning) {
            console.log(`${C.yellow}Moss 引擎未启动。${C.reset}\n`);
            continue;
          }
          const res = await engine.undoLastTurn();
          if (!res) {
            console.log(`${C.yellow}当前会话没有可回退的上一轮对话。${C.reset}\n`);
            continue;
          }
          console.log(`${C.green}↩ 已回退上一轮对话上下文。${C.reset}`);
          try {
            const dirty = execFileSync('git', ['status', '-s'], { cwd, encoding: 'utf8' }).trim();
            if (dirty) {
              const count = dirty.split('\n').length;
              console.log(
                `${C.dim}  提示：当前目录有 ${count} 处本地文件变更，可输入 /diff 查看或用 git checkout 还原。${C.reset}`,
              );
            }
          } catch {
            // Not a git repo
          }
          console.log('');
          continue;
        }

        if (lower === '/resume') {
          if (!engine.isRunning) {
            console.log(`${C.yellow}Moss 引擎未启动，请先运行 /model。${C.reset}\n`);
            continue;
          }
          const threads = await engine.listThreads(12);
          if (threads.length === 0) {
            console.log(`${C.dim}暂无可恢复的历史会话。${C.reset}\n`);
            continue;
          }
          console.log(`\n${C.bold}${C.cyan}=== Moss 历史会话 (/resume) ===${C.reset}`);
          threads.forEach((t, idx) => {
            const currentMark = t.id === engine.activeThreadId ? `${C.green}*${C.reset}` : ' ';
            const title = truncateVisual(t.name || t.preview || '(空会话)', 56);
            const timeStr = t.updatedAt
              ? new Date(t.updatedAt * 1000).toLocaleString('zh-CN', {
                  month: '2-digit',
                  day: '2-digit',
                  hour: '2-digit',
                  minute: '2-digit',
                })
              : '';
            console.log(
              `  ${currentMark} [${String(idx + 1).padStart(2)}] ${title}${timeStr ? `  ${C.dim}${timeStr}${C.reset}` : ''}`,
            );
          });
          const pick = (await askLine(`\n选择要恢复的会话序号 [1-${threads.length}]（0 取消）：`)).trim();
          if (!pick || pick === '0') {
            console.log('');
            continue;
          }
          const pIdx = Number(pick) - 1;
          if (!Number.isInteger(pIdx) || pIdx < 0 || pIdx >= threads.length) {
            console.log(`${C.yellow}无效序号。${C.reset}\n`);
            continue;
          }
          const target = threads[pIdx];
          const resumed = await engine.resumeThread(target.id, {
            model: activeProfile?.model,
            cwd,
            approvalPolicy: permissionMode === 'turbo' ? 'never' : 'on-request',
            sandbox: permissionMode === 'turbo' ? 'danger-full-access' : 'workspace-write',
          });
          lastTokens = 0;
          console.log(
            `${C.green}✅ 已恢复会话：${truncateVisual(resumed.name || resumed.preview || resumed.id, 60)}${C.reset}\n`,
          );
          continue;
        }

        if (lower === '/copy') {
          if (!lastAssistantMessage) {
            console.log(`${C.yellow}当前还没有可复制的 Moss 回复。${C.reset}\n`);
            continue;
          }
          const copyCmd: [string, string[]] =
            process.platform === 'darwin'
              ? ['pbcopy', []]
              : process.platform === 'win32'
                ? ['clip', []]
                : ['xclip', ['-selection', 'clipboard']];
          const res = spawnSync(copyCmd[0], copyCmd[1], {
            input: lastAssistantMessage,
            encoding: 'utf8',
          });
          if (res.status === 0) {
            console.log(
              `${C.green}✅ 已复制上一条回复到剪贴板（${lastAssistantMessage.length} 字符）。${C.reset}\n`,
            );
          } else {
            console.log(
              `${C.yellow}⚠️  剪贴板命令 (${copyCmd[0]}) 不可用，请手动复制。${C.reset}\n`,
            );
          }
          continue;
        }

        if (lower === '/diff') {
          try {
            const statusOut = execFileSync('git', ['status', '-s'], { cwd, encoding: 'utf8' }).trim();
            const statOut = execFileSync('git', ['diff', '--stat'], { cwd, encoding: 'utf8' }).trim();
            if (!statusOut && !statOut) {
              console.log(`${C.dim}当前目录工作区干净，没有未提交的 Git 改动。${C.reset}\n`);
              continue;
            }
            console.log(`\n${C.bold}${C.cyan}=== 当前目录 Git 改动 (/diff) ===${C.reset}`);
            if (statusOut) {
              console.log(`${C.dim}${statusOut}${C.reset}`);
            }
            if (statOut) {
              console.log(`\n${statOut}`);
              const diffOut = execFileSync('git', ['diff', '--color=always'], {
                cwd,
                encoding: 'utf8',
              });
              const diffLines = diffOut.split('\n');
              const maxLines = 60;
              console.log('\n' + diffLines.slice(0, maxLines).join('\n'));
              if (diffLines.length > maxLines) {
                console.log(
                  `${C.dim}... 省略剩余 ${diffLines.length - maxLines} 行（可在终端运行 git diff 查看全部）${C.reset}`,
                );
              }
            }
            console.log('');
          } catch {
            console.log(`${C.yellow}当前目录不是 Git 仓库（${cwd}）。${C.reset}\n`);
          }
          continue;
        }

        if (lower === '/verbose' || lower === '/compact') {
          const arg = rest[0]?.toLowerCase();
          if (lower === '/compact' || arg === 'off' || arg === 'compact') {
            toolDisplayMode = 'compact';
          } else if (arg === 'on' || arg === 'verbose') {
            toolDisplayMode = 'verbose';
          } else {
            toolDisplayMode = toolDisplayMode === 'compact' ? 'verbose' : 'compact';
          }
          presenter.setMode(toolDisplayMode);
          saveMossSettings({ toolDisplay: toolDisplayMode });
          console.log(
            `${C.green}✅ 工具显示已切换为：${toolDisplayMode === 'compact' ? '极简折叠模式（只读检查合并为 1 行）' : '详细模式（每条工具单行展开）'}${C.reset}\n`,
          );
          continue;
        }

        if (lower === '/permissions' || lower === '/perm' || lower === '/mode') {
          const arg = rest[0]?.toLowerCase();
          let nextMode: PermissionMode | null = null;
          if (arg === 'turbo' || arg === 'auto' || arg === 'review') {
            saveMossSettings({ permissionMode: arg });
            console.log(`${C.green}✅ 已切换为 ${formatPermissionMode(arg)}。${C.reset}`);
            nextMode = arg;
          } else {
            nextMode = await runPermissionsInteractiveMenu(permissionMode);
          }
          if (nextMode && nextMode !== permissionMode) {
            permissionMode = nextMode;
            sessionApprovedKeys.clear();
            await bootEngine();
            printBanner();
          }
          continue;
        }

        if (lower === '/model' || lower === '/provider') {
          const changed = await runModelInteractiveMenu(activeProfile);
          if (changed) {
            // Clear one-shot CLI overrides so newly picked profile takes effect immediately
            opts.profileName = undefined;
            opts.modelOverride = undefined;
            opts.baseUrlOverride = undefined;
            await bootEngine();
            printBanner();
          }
          continue;
        }

        if (lower === '/key') {
          if (!activeProfile) {
            console.log(`${C.yellow}尚未配置模型，请先运行 /model。${C.reset}\n`);
            continue;
          }
          const updated = await runModelKeyWizard(activeProfile);
          if (updated) {
            await bootEngine();
            printBanner();
          }
          continue;
        }

        if (lower === '/device' || lower === '/connect') {
          const changed = await runDeviceInteractiveMenu();
          if (changed) {
            const dev = getActiveDeviceSummary();
            if (dev.device) {
              const p = await testDeviceSsh(
                dev.device.host,
                dev.device.port,
                dev.device.user,
                dev.password,
                dev.device.auth.privateKeyPath,
              );
              deviceOnline = p.ok;
              activeBoardLabel = p.ok ? `${p.model || 'RDK'}${p.temp ? ` ${p.temp}` : ''}` : '';
              lastKnownOnline = p.ok;
              lastKnownDeviceHost = `${dev.device.user}@${dev.device.host}:${dev.device.port}`;
              updateWindowTitle();
            } else {
              deviceOnline = false;
              activeBoardLabel = '';
              lastKnownOnline = false;
              lastKnownDeviceHost = '';
              updateWindowTitle();
            }
            console.log(`${C.dim}正在同步设备配置到 Moss 工具层...${C.reset}`);
            await bootEngine();
            printBanner();
          } else {
            await refreshDeviceStatus(false);
          }
          continue;
        }

        if (lower === '/tools') {
          const statuses = engine.mcpStatuses;
          console.log(`\n${C.bold}${C.cyan}Moss 已挂载工具层（16 个零登录工具）：${C.reset}`);
          console.log(
            `  • ${C.bold}rdk-device${C.reset} [${statuses['rdk-device'] || 'configured'}] (10): device_list, device_connect, device_exec, device_process, device_file_read, device_file_write, device_sync, device_probe, device_fleet_probe, schematic_read`,
          );
          console.log(
            `  • ${C.bold}rdk-docs${C.reset}   [${statuses['rdk-docs'] || 'configured'}] (6):  list_manuals, list_toc, search_docs, get_page, search_skills, get_skill\n`,
          );
          continue;
        }

        if (lower === '/skills') {
          const assets = resolveReMossAssets();
          console.log(`\n${C.bold}${C.cyan}Moss 已加载 Skill：${C.reset}`);
          console.log(
            `  • ${C.green}rdk-board-diagnostics${C.reset} (本地 5 关验活 · 全系 RDK 通用诊断) — ${assets.skillsDir}/rdk-board-diagnostics/SKILL.md`,
          );
          console.log(
            `  • ${C.cyan}rdk-docs 官方动态 Skill 库${C.reset} (28+ 官方 Skill，按需只读检索)\n`,
          );
          continue;
        }

        if (lower === '/doctor') {
          const assets = resolveReMossAssets();
          const dev = getActiveDeviceSummary();
          const online = await refreshDeviceStatus(false);
          console.log(`\n${C.bold}${C.cyan}=== Moss 运行环境体检 ===${C.reset}`);
          console.log(`  ${engine.isRunning ? `${C.green}✅${C.reset}` : `${C.yellow}⚠${C.reset}`} Moss 引擎状态 : ${engine.isRunning ? '运行中 (JSON-RPC ready)' : '未启动'}`);
          console.log(`  ${fs.existsSync(assets.mcpEntry) ? `${C.green}✅${C.reset}` : `${C.red}❌${C.reset}`} RDK 设备 MCP  : ${assets.mcpEntry}`);
          console.log(`  ${fs.existsSync(assets.protocolFile) ? `${C.green}✅${C.reset}` : `${C.red}❌${C.reset}`} 全局运行协议  : ${assets.protocolFile}`);
          console.log(`  ${fs.existsSync(`${assets.skillsDir}/rdk-board-diagnostics/SKILL.md`) ? `${C.green}✅${C.reset}` : `${C.red}❌${C.reset}`} 本地诊断 Skill: rdk-board-diagnostics`);
          console.log(`  ${activeProfile ? `${C.green}✅${C.reset}` : `${C.yellow}⚠${C.reset}`} 当前大模型    : ${activeProfile ? `${activeProfile.model} (${activeProfile.name})` : '未配置 (运行 /model)'}`);
          console.log(
            `  ${dev.device && online ? `${C.green}✅${C.reset}` : `${C.yellow}⚠${C.reset}`} 当前 RDK 设备 : ${
              dev.device
                ? `${online ? '在线' : '离线 / 未连接'} · ${formatDeviceMask(dev.device)}`
                : '未连接 (运行 /device)'
            }`,
          );
          console.log(`  ${C.green}✅${C.reset} 执行权限模式  : ${formatPermissionMode(permissionMode)}\n`);
          continue;
        }

        if (lower === '/new' || lower === '/clear') {
          lastTokens = 0;
          await refreshDeviceStatus(false);
          if (engine.isRunning) {
            await engine.newThread({
              model: activeProfile?.model,
              cwd,
              approvalPolicy: permissionMode === 'turbo' ? 'never' : 'on-request',
              sandbox: permissionMode === 'turbo' ? 'danger-full-access' : 'workspace-write',
            });
          }
          output.write('\x1b[2J\x1b[H');
          printBanner();
          console.log(`${C.green}✓ 已开启全新 Moss 对话。${C.reset}\n`);
          continue;
        }

        if (lower === '/probe') {
          if (!engine.isRunning) {
            console.log(`${C.yellow}请先用 /model 配置模型。${C.reset}\n`);
            continue;
          }
          const promptText =
            rest.length > 0
              ? `请对当前 RDK 设备执行只读探测：${rest.join(' ')}`
              : '请用只读探针查一下当前默认 RDK 设备的型号、固件、温度、BPU 占用、内存、磁盘、相机和 ROS 状态，给出简洁报告。';
          busy = true;
          mdStream.reset();
          presenter.resetTurn();
          startBusyLiveInput();
          startSpinner('Moss 正在探测板卡...');
          await new Promise<void>((res) => {
            turnDoneResolver = res;
            engine.sendTurn(promptText).catch((err) => {
              stopSpinner();
              stopBusyLiveInput(true);
              console.error(`${C.red}发送失败：${err instanceof Error ? err.message : String(err)}${C.reset}\n`);
              busy = false;
              turnDoneResolver = null;
              res();
            });
          });
          continue;
        }

        console.log(`${C.yellow}未知命令 "${cmd}"，输入 / 查看全部可用命令。${C.reset}\n`);
        } catch (err) {
          console.log(
            `${C.yellow}⚠️  操作未完成：${err instanceof Error ? err.message : String(err)}（已返回 Moss 对话）${C.reset}\n`,
          );
        }
        continue;
      }

      // Regular chat turn
      if (!engine.isRunning) {
        console.log(`${C.yellow}请先输入 /model 配置一个大模型（或 /doctor 检查状态）。${C.reset}\n`);
        continue;
      }

      busy = true;
      lastUserMessage = line;
      currentAssistantText = '';
      mdStream.reset();
      presenter.resetTurn();
      startBusyLiveInput();
      startSpinner(planMode ? 'Moss (Plan 只读模式) 正在分析...' : 'Moss 正在思考...');
      const outgoingPrompt = planMode
        ? `[Moss Plan Mode — 只读规划模式：请仅做只读探查与方案设计，禁止修改任何本地或板端文件、禁止执行写入/安装/重启类变更命令；请直接输出清晰方案等待用户确认。]\n\n${line}`
        : line;
      await new Promise<void>((res) => {
        turnDoneResolver = res;
        engine.sendTurn(outgoingPrompt).catch((err) => {
          stopSpinner();
          stopBusyLiveInput(true);
          console.error(`${C.red}发送失败：${err instanceof Error ? err.message : String(err)}${C.reset}\n`);
          busy = false;
          turnDoneResolver = null;
          res();
        });
      });
    }

    return 0;
  } finally {
    if (deviceWatchTimer) {
      clearInterval(deviceWatchTimer);
      deviceWatchTimer = null;
    }
    stopSpinner();
    stopBusyLiveInput(false);
    process.off('SIGINT', onSigInt);
    await engine.stop();
  }
}
