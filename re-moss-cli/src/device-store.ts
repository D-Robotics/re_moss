import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client } from 'ssh2';
import {
  deleteSecret,
  ensureReMossHome,
  getReMossHome,
  loadSecretsFile,
  maskSecret,
  saveSecret,
} from './secrets.js';

export interface SavedDevice {
  deviceId: string;
  host: string;
  port: number;
  user: string;
  kind: 'rdk' | 'linux';
  auth: {
    method: 'password' | 'private-key' | 'ssh-agent';
    passwordEnv?: string;
    privateKeyPath?: string;
  };
}

interface DeviceStoreFile {
  defaultDeviceId?: string;
  devices: SavedDevice[];
}

export function getDevicesStorePath(): string {
  return path.join(getReMossHome(), 'devices.json');
}

export function normalizeDeviceSecretKey(deviceId: string): string {
  const slug = deviceId
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `RE_MOSS_DEVICE_PASSWORD_${slug || 'DEFAULT'}`;
}

export function loadDevicesStore(): DeviceStoreFile {
  const filePath = getDevicesStorePath();
  if (!fs.existsSync(filePath)) return { devices: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<DeviceStoreFile>;
    return {
      defaultDeviceId: typeof parsed.defaultDeviceId === 'string' ? parsed.defaultDeviceId : undefined,
      devices: Array.isArray(parsed.devices) ? parsed.devices : [],
    };
  } catch {
    return { devices: [] };
  }
}

export function saveDevicesStore(store: DeviceStoreFile): void {
  ensureReMossHome();
  fs.writeFileSync(getDevicesStorePath(), JSON.stringify(store, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
}

export function resolveDevicePassword(device: SavedDevice): string | undefined {
  const secrets = loadSecretsFile();
  const envName = device.auth.passwordEnv || 'RE_MOSS_DEVICE_PASSWORD';
  return (
    process.env[envName]?.trim() ||
    secrets[envName]?.trim() ||
    process.env.RE_MOSS_DEVICE_PASSWORD?.trim() ||
    secrets.RE_MOSS_DEVICE_PASSWORD?.trim() ||
    undefined
  );
}

export function getActiveDeviceSummary(): {
  device: SavedDevice | null;
  password?: string;
  source: string;
} {
  const store = loadDevicesStore();
  if (store.devices.length > 0) {
    const dev =
      store.devices.find((d) => d.deviceId === store.defaultDeviceId) || store.devices[0];
    return {
      device: dev,
      password: resolveDevicePassword(dev),
      source: 'saved',
    };
  }
  const envHost = process.env.RE_MOSS_DEVICE_HOST?.trim();
  if (envHost) {
    const dev: SavedDevice = {
      deviceId: 'env-default',
      host: envHost,
      port: Number(process.env.RE_MOSS_DEVICE_PORT || 22),
      user: process.env.RE_MOSS_DEVICE_USER?.trim() || 'root',
      kind: (process.env.RE_MOSS_DEVICE_KIND?.trim() as 'rdk' | 'linux') || 'rdk',
      auth: { method: 'password', passwordEnv: 'RE_MOSS_DEVICE_PASSWORD' },
    };
    return {
      device: dev,
      password: resolveDevicePassword(dev),
      source: 'env',
    };
  }
  return { device: null, source: 'none' };
}

export function buildDeviceEnvVars(): Record<string, string> {
  const out: Record<string, string> = {};
  const secrets = loadSecretsFile();
  // Inject all saved device passwords so rdk-device-mcp can resolve any saved deviceId seamlessly
  for (const [k, v] of Object.entries(secrets)) {
    if (k.startsWith('RE_MOSS_DEVICE_PASSWORD')) {
      out[k] = v;
    }
  }
  const active = getActiveDeviceSummary();
  if (active.device) {
    out.RE_MOSS_DEVICE_HOST = active.device.host;
    out.RE_MOSS_DEVICE_PORT = String(active.device.port);
    out.RE_MOSS_DEVICE_USER = active.device.user;
    out.RE_MOSS_DEVICE_KIND = active.device.kind;
    if (active.password) {
      out.RE_MOSS_DEVICE_PASSWORD = active.password;
      if (active.device.auth.passwordEnv) {
        out[active.device.auth.passwordEnv] = active.password;
      }
    }
  }
  return out;
}

export function upsertSavedDevice(
  device: SavedDevice,
  password?: string,
  makeDefault = true,
): DeviceStoreFile {
  const store = loadDevicesStore();
  if (device.auth.method === 'password' && password) {
    const secretKey = device.auth.passwordEnv || normalizeDeviceSecretKey(device.deviceId);
    device.auth.passwordEnv = secretKey;
    saveSecret(secretKey, password);
  }
  const idx = store.devices.findIndex(
    (d) => d.deviceId === device.deviceId || (d.host === device.host && d.port === device.port),
  );
  if (idx >= 0) store.devices[idx] = device;
  else store.devices.push(device);
  if (makeDefault || !store.defaultDeviceId) {
    store.defaultDeviceId = device.deviceId;
  }
  saveDevicesStore(store);
  return store;
}

export function switchSavedDevice(deviceId: string): SavedDevice {
  const store = loadDevicesStore();
  const found = store.devices.find((d) => d.deviceId === deviceId || d.host === deviceId);
  if (!found) throw new Error(`Device "${deviceId}" not found.`);
  store.defaultDeviceId = found.deviceId;
  saveDevicesStore(store);
  return found;
}

export function removeSavedDevice(deviceId: string): void {
  const store = loadDevicesStore();
  const target = store.devices.find((d) => d.deviceId === deviceId || d.host === deviceId);
  if (!target) throw new Error(`Device "${deviceId}" not found.`);
  store.devices = store.devices.filter((d) => d.deviceId !== target.deviceId);
  if (store.defaultDeviceId === target.deviceId) {
    store.defaultDeviceId = store.devices[0]?.deviceId;
  }
  saveDevicesStore(store);
  if (
    target.auth.passwordEnv &&
    target.auth.passwordEnv.startsWith('RE_MOSS_DEVICE_PASSWORD_')
  ) {
    deleteSecret(target.auth.passwordEnv);
  }
}

export async function testDeviceSsh(
  host: string,
  port: number,
  user: string,
  password?: string,
  privateKeyPath?: string,
): Promise<{ ok: boolean; model?: string; firmware?: string; temp?: string; error?: string }> {
  return new Promise((resolve) => {
    const client = new Client();
    let settled = false;
    const finish = (res: {
      ok: boolean;
      model?: string;
      firmware?: string;
      temp?: string;
      error?: string;
    }) => {
      if (settled) return;
      settled = true;
      try {
        client.end();
      } catch {}
      resolve(res);
    };

    const timer = setTimeout(() => finish({ ok: false, error: 'SSH connection timed out (8s)' }), 8000);

    client.on('ready', () => {
      const cmd =
        'echo "MODEL=$(tr -d "\\0" < /sys/firmware/devicetree/base/model 2>/dev/null || uname -m)"; ' +
        'echo "FW=$(cat /etc/version 2>/dev/null || echo N/A)"; ' +
        'for z in /sys/class/thermal/thermal_zone*; do [ -r "$z/temp" ] || continue; t=$(cat "$z/type" 2>/dev/null); v=$(cat "$z/temp" 2>/dev/null); case "$t" in *cpu*|*CPU*) awk -v v="$v" \'BEGIN{printf "TEMP=%.1fC\\n", v/1000}\'; break;; esac; done';
      client.exec(cmd, (err, stream) => {
        if (err) {
          clearTimeout(timer);
          finish({ ok: false, error: err.message });
          return;
        }
        let out = '';
        stream.on('data', (d: Buffer) => (out += d.toString()));
        stream.on('close', () => {
          clearTimeout(timer);
          const model = out.match(/^MODEL=(.*)$/m)?.[1]?.trim() || 'Linux';
          const firmware = out.match(/^FW=(.*)$/m)?.[1]?.trim();
          const temp = out.match(/^TEMP=(.*)$/m)?.[1]?.trim();
          finish({ ok: true, model, firmware, temp });
        });
      });
    });

    client.on('error', (err) => {
      clearTimeout(timer);
      finish({ ok: false, error: err.message });
    });

    const connectCfg: Record<string, unknown> = {
      host,
      port,
      username: user,
      readyTimeout: 7000,
    };
    if (privateKeyPath && fs.existsSync(privateKeyPath)) {
      connectCfg.privateKey = fs.readFileSync(privateKeyPath);
    } else if (password) {
      connectCfg.password = password;
    } else if (process.env.SSH_AUTH_SOCK) {
      connectCfg.agent = process.env.SSH_AUTH_SOCK;
    }
    client.connect(connectCfg);
  });
}

/**
 * Verify a real SSH server is listening by reading its protocol banner (`SSH-...`).
 * Unlike a plain TCP connect check, this is immune to VPN / Clash / TUN fake-connect ACKs.
 */
export function probeDeviceReachable(
  host: string,
  port = 22,
  timeoutMs = 500,
): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    let banner = '';
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(hardTimer);
      sock.destroy();
      resolve(ok);
    };
    const hardTimer = setTimeout(() => finish(false), timeoutMs);
    sock.setTimeout(timeoutMs);
    sock.on('data', (chunk: Buffer) => {
      banner += chunk.toString('latin1');
      if (banner.startsWith('SSH-')) {
        finish(true);
      } else if (banner.length >= 16) {
        finish(false);
      }
    });
    sock.once('end', () => finish(banner.startsWith('SSH-')));
    sock.once('close', () => finish(banner.startsWith('SSH-')));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, host);
  });
}

function probePort22(host: string, timeoutMs = 450): Promise<boolean> {
  return probeDeviceReachable(host, 22, timeoutMs);
}

export async function scanLanForSshDevices(explicitSubnet?: string): Promise<string[]> {
  const subnets = new Set<string>();
  if (explicitSubnet) {
    subnets.add(explicitSubnet.replace(/\.$/, ''));
  } else {
    const ifaces = os.networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      for (const e of entries ?? []) {
        if (e.family === 'IPv4' && !e.internal) {
          const parts = e.address.split('.');
          if (parts.length === 4) {
            subnets.add(`${parts[0]}.${parts[1]}.${parts[2]}`);
          }
        }
      }
    }
    // Common RDK USB-Ethernet subnet
    subnets.add('192.168.127');
  }

  const hosts: string[] = [];
  for (const sub of subnets) {
    for (let i = 1; i <= 254; i++) hosts.push(`${sub}.${i}`);
  }

  const found: string[] = [];
  let idx = 0;
  const concurrency = 48;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (idx < hosts.length) {
        const ip = hosts[idx++];
        if (await probePort22(ip)) found.push(ip);
      }
    }),
  );
  return found.sort();
}

export function formatDeviceMask(device: SavedDevice): string {
  const pw = resolveDevicePassword(device);
  return `${device.user}@${device.host}:${device.port} (${device.kind}, auth=${device.auth.method}:${maskSecret(pw)})`;
}
