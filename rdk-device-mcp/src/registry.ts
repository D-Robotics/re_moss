import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { SshDeviceConnection } from './ssh-connection.js';
import type { DeviceAuthConfig, DeviceKind, DeviceTarget } from './types.js';

interface DeviceStoreFile {
  defaultDeviceId?: string;
  devices: DeviceTarget[];
}

const DEFAULT_STORE_PATH = path.join(os.homedir(), '.re_moss', 'devices.json');

export class DeviceRegistry {
  private readonly storePath: string;
  private readonly connections = new Map<string, SshDeviceConnection>();
  private readonly ephemeralTargets = new Map<string, DeviceTarget>();
  private activeDeviceId: string | null = null;
  private loaded = false;
  private store: DeviceStoreFile = { devices: [] };

  constructor(storePath?: string) {
    this.storePath = storePath ?? process.env.RE_MOSS_DEVICES_FILE ?? DEFAULT_STORE_PATH;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await fs.readFile(this.storePath, 'utf8');
      const parsed = JSON.parse(raw) as DeviceStoreFile;
      if (parsed && Array.isArray(parsed.devices)) {
        this.store = parsed;
        this.activeDeviceId = parsed.defaultDeviceId ?? parsed.devices[0]?.deviceId ?? null;
      }
    } catch {
      // Fresh store
    }
  }

  private async save(): Promise<void> {
    await fs.mkdir(path.dirname(this.storePath), { recursive: true });
    this.store.defaultDeviceId = this.activeDeviceId ?? undefined;
    await fs.writeFile(this.storePath, JSON.stringify(this.store, null, 2) + '\n', 'utf8');
  }

  /** Build an ephemeral target from environment variables if configured. */
  private envDeviceTarget(): DeviceTarget | null {
    const host = (process.env.RE_MOSS_DEVICE_HOST || process.env.MOSS_DEVICE_HOST || '').trim();
    if (!host) return null;
    const port = Number(process.env.RE_MOSS_DEVICE_PORT || process.env.MOSS_DEVICE_PORT || '22') || 22;
    const user = (process.env.RE_MOSS_DEVICE_USER || process.env.MOSS_DEVICE_USER || 'root').trim();
    const kindRaw = (process.env.RE_MOSS_DEVICE_KIND || process.env.MOSS_DEVICE_KIND || 'rdk').trim();
    const kind: DeviceKind = kindRaw === 'linux' ? 'linux' : 'rdk';
    const keyPath = (process.env.RE_MOSS_DEVICE_KEY || process.env.MOSS_DEVICE_KEY || '').trim();
    const auth: DeviceAuthConfig = keyPath
      ? { method: 'private-key', privateKeyPath: keyPath }
      : process.env.RE_MOSS_DEVICE_PASSWORD
        ? { method: 'password', passwordEnvVar: 'RE_MOSS_DEVICE_PASSWORD' }
        : process.env.MOSS_DEVICE_PASSWORD
          ? { method: 'password', passwordEnvVar: 'MOSS_DEVICE_PASSWORD' }
          : { method: 'ssh-agent' };
    return {
      deviceId: (process.env.RE_MOSS_DEVICE_ID || 'env-default').trim(),
      kind,
      host,
      port,
      user,
      auth,
    };
  }

  async listTargets(): Promise<{ defaultDeviceId: string | null; targets: DeviceTarget[] }> {
    await this.ensureLoaded();
    const targets = [...this.store.devices];
    for (const ep of this.ephemeralTargets.values()) {
      const idx = targets.findIndex((d) => d.deviceId === ep.deviceId);
      if (idx >= 0) targets[idx] = ep;
      else targets.push(ep);
    }
    const envTarget = this.envDeviceTarget();
    if (envTarget && !targets.some((d) => d.deviceId === envTarget.deviceId)) {
      targets.unshift(envTarget);
    }
    const defaultId = this.activeDeviceId ?? envTarget?.deviceId ?? targets[0]?.deviceId ?? null;
    return { defaultDeviceId: defaultId, targets };
  }

  async resolveTarget(deviceId?: string): Promise<DeviceTarget> {
    const { defaultDeviceId, targets } = await this.listTargets();
    const wanted = deviceId?.trim() || defaultDeviceId;
    if (!wanted) {
      throw new Error(
        'No device configured. Call device_connect(action="connect", host=...) or set RE_MOSS_DEVICE_HOST + RE_MOSS_DEVICE_PASSWORD.',
      );
    }
    const found = targets.find((d) => d.deviceId === wanted || d.host === wanted);
    if (!found) {
      throw new Error(
        `Device "${wanted}" not found. Known devices: ${targets.map((d) => d.deviceId).join(', ') || '(none)'}`,
      );
    }
    return found;
  }

  async getConnection(deviceId?: string): Promise<SshDeviceConnection> {
    const target = await this.resolveTarget(deviceId);
    let conn = this.connections.get(target.deviceId);
    if (!conn) {
      conn = new SshDeviceConnection(target);
      this.connections.set(target.deviceId, conn);
    }
    return conn;
  }

  isLive(deviceId: string): boolean {
    return this.connections.get(deviceId)?.isConnected ?? false;
  }

  async upsertAndConnect(target: DeviceTarget, persist = true): Promise<SshDeviceConnection> {
    await this.ensureLoaded();
    // Tear down any previous connection for this ID
    const prev = this.connections.get(target.deviceId);
    if (prev) {
      await prev.close();
      this.connections.delete(target.deviceId);
    }
    const conn = new SshDeviceConnection(target);
    // Verify connectivity immediately
    const probe = await conn.execOneShot('echo RE_MOSS_OK && uname -m', { timeoutMs: 10_000 });
    if (probe.exitCode !== 0 || !probe.stdout.includes('RE_MOSS_OK')) {
      await conn.close();
      throw new Error(`SSH handshake succeeded but probe failed: ${probe.stderr || probe.stdout}`);
    }
    this.connections.set(target.deviceId, conn);
    this.activeDeviceId = target.deviceId;
    if (persist) {
      this.ephemeralTargets.delete(target.deviceId);
      const idx = this.store.devices.findIndex((d) => d.deviceId === target.deviceId);
      if (idx >= 0) this.store.devices[idx] = target;
      else this.store.devices.push(target);
      await this.save();
    } else {
      this.ephemeralTargets.set(target.deviceId, target);
    }
    return conn;
  }

  async switchActive(deviceId: string): Promise<DeviceTarget> {
    const target = await this.resolveTarget(deviceId);
    this.activeDeviceId = target.deviceId;
    await this.save();
    return target;
  }

  async removeDevice(deviceId: string): Promise<boolean> {
    await this.ensureLoaded();
    const prev = this.connections.get(deviceId);
    if (prev) {
      await prev.close();
      this.connections.delete(deviceId);
    }
    const hadEphemeral = this.ephemeralTargets.delete(deviceId);
    const before = this.store.devices.length;
    this.store.devices = this.store.devices.filter((d) => d.deviceId !== deviceId);
    if (this.activeDeviceId === deviceId) {
      this.activeDeviceId = this.store.devices[0]?.deviceId ?? null;
    }
    if (this.store.devices.length !== before) {
      await this.save();
      return true;
    }
    return hadEphemeral;
  }

  async closeAll(): Promise<void> {
    const all = [...this.connections.values()];
    this.connections.clear();
    await Promise.all(all.map((c) => c.close().catch(() => {})));
  }
}

/** Fast TCP port-22 scan across a private /24 subnet (~1.5s). */
export async function scanSubnetSsh(
  subnetPrefix?: string,
  port = 22,
  timeoutMs = 350,
): Promise<{ subnet: string; hosts: string[]; durationMs: number }> {
  const t0 = Date.now();
  let prefix = subnetPrefix?.trim().replace(/\.$/, '');
  if (!prefix) {
    // Pick first private IPv4 interface (prefer 192.168.127.* RDK USB/Eth link first)
    const ifaces = os.networkInterfaces();
    const candidates: string[] = [];
    for (const entries of Object.values(ifaces)) {
      for (const info of entries ?? []) {
        if (info.family !== 'IPv4' || info.internal) continue;
        if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(info.address)) {
          candidates.push(info.address.split('.').slice(0, 3).join('.'));
        }
      }
    }
    prefix = candidates.find((p) => p === '192.168.127') ?? candidates[0];
    if (!prefix) {
      throw new Error('No private IPv4 network interface found. Specify subnet (e.g. "192.168.127").');
    }
  }
  if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(prefix)) {
    throw new Error(`Invalid /24 subnet prefix "${prefix}". Expected format like "192.168.127".`);
  }

  const ips: string[] = [];
  for (let i = 1; i <= 254; i++) ips.push(`${prefix}.${i}`);

  const checkOne = (ip: string): Promise<string | null> =>
    new Promise((resolve) => {
      const sock = net.connect({ host: ip, port, timeout: timeoutMs });
      sock.once('connect', () => {
        sock.destroy();
        resolve(ip);
      });
      sock.once('timeout', () => {
        sock.destroy();
        resolve(null);
      });
      sock.once('error', () => {
        sock.destroy();
        resolve(null);
      });
    });

  const found: string[] = [];
  const batchSize = 64;
  for (let i = 0; i < ips.length; i += batchSize) {
    const res = await Promise.all(ips.slice(i, i + batchSize).map(checkOne));
    for (const ip of res) {
      if (ip) found.push(ip);
    }
  }
  return { subnet: `${prefix}.0/24`, hosts: found, durationMs: Date.now() - t0 };
}
