import { DeviceRegistry, scanSubnetSsh } from '../registry.js';
import type { DeviceAuthConfig, DeviceKind, DeviceTarget } from '../types.js';

export async function handleDeviceList(registry: DeviceRegistry): Promise<string> {
  const { defaultDeviceId, targets } = await registry.listTargets();
  if (targets.length === 0) {
    return (
      'No devices configured.\n' +
      'Next step: call device_connect(action="scan") to discover boards on LAN, ' +
      'or device_connect(action="connect", host="192.168.127.10", user="root", password_env="RE_MOSS_DEVICE_PASSWORD").'
    );
  }
  const lines = targets.map((d) => {
    const isDefault = d.deviceId === defaultDeviceId ? ' [default]' : '';
    const live = registry.isLive(d.deviceId) ? 'connected' : 'idle';
    const authDesc =
      d.auth.method === 'password'
        ? `password(env:${d.auth.passwordEnvVar || 'RE_MOSS_DEVICE_PASSWORD'})`
        : d.auth.method === 'private-key'
          ? `key(${d.auth.privateKeyPath})`
          : 'ssh-agent';
    return `- ${d.deviceId}${isDefault}: ${d.user}@${d.host}:${d.port} (${d.kind}, ${live}, auth=${authDesc})`;
  });
  return `Configured devices (${targets.length}):\n${lines.join('\n')}`;
}

export interface DeviceConnectInput {
  action: 'connect' | 'switch' | 'remove' | 'scan';
  device_id?: string;
  host?: string;
  port?: number;
  user?: string;
  kind?: DeviceKind;
  auth_method?: 'password' | 'private-key' | 'ssh-agent';
  password_env?: string;
  private_key_path?: string;
  subnet?: string;
  persist?: boolean;
}

export async function handleDeviceConnect(
  registry: DeviceRegistry,
  input: DeviceConnectInput,
): Promise<string> {
  if (input.action === 'scan') {
    const res = await scanSubnetSsh(input.subnet, input.port ?? 22);
    if (res.hosts.length === 0) {
      return `Scanned ${res.subnet} in ${res.durationMs}ms: no hosts with SSH port ${input.port ?? 22} open.`;
    }
    return (
      `Scanned ${res.subnet} in ${res.durationMs}ms — found ${res.hosts.length} SSH-reachable host(s):\n` +
      res.hosts.map((ip) => `- ${ip}`).join('\n') +
      `\nNext step: call device_connect(action="connect", host="<ip>", user="root", password_env="RE_MOSS_DEVICE_PASSWORD").`
    );
  }

  if (input.action === 'switch') {
    if (!input.device_id) {
      return 'Error: device_id is required when action="switch".';
    }
    const target = await registry.switchActive(input.device_id);
    return `Switched default device to ${target.deviceId} (${target.user}@${target.host}:${target.port}).`;
  }

  if (input.action === 'remove') {
    if (!input.device_id) {
      return 'Error: device_id is required when action="remove".';
    }
    const removed = await registry.removeDevice(input.device_id);
    return removed
      ? `Removed device "${input.device_id}" and closed its SSH connection.`
      : `Device "${input.device_id}" was not in the saved registry (active connection closed if any).`;
  }

  // action === 'connect'
  if (!input.host?.trim()) {
    return 'Error: host is required when action="connect".';
  }
  const host = input.host.trim();
  const port = input.port ?? 22;
  const user = (input.user || 'root').trim();
  const kind: DeviceKind = input.kind ?? 'rdk';
  const deviceId = (input.device_id || `rdk-${host.replace(/[^a-zA-Z0-9]/g, '-')}`).trim();

  const method =
    input.auth_method ??
    (input.private_key_path ? 'private-key' : 'password');
  const auth: DeviceAuthConfig =
    method === 'private-key'
      ? { method: 'private-key', privateKeyPath: input.private_key_path }
      : method === 'ssh-agent'
        ? { method: 'ssh-agent' }
        : { method: 'password', passwordEnvVar: input.password_env || 'RE_MOSS_DEVICE_PASSWORD' };

  const target: DeviceTarget = { deviceId, kind, host, port, user, auth };
  const conn = await registry.upsertAndConnect(target, input.persist ?? true);
  return `Connected to ${target.deviceId} (${conn.endpoint}, kind=${target.kind}) and set as default device.`;
}
