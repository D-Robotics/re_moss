export type DeviceKind = 'rdk' | 'linux';

export interface DeviceAuthConfig {
  method: 'password' | 'private-key' | 'ssh-agent';
  /** Environment variable holding the password (never stored as plaintext on disk). */
  passwordEnvVar?: string;
  /** Path to SSH private key file (`~/` expanded at connect time). */
  privateKeyPath?: string;
  /** Optional environment variable holding private key passphrase. */
  passphraseEnvVar?: string;
}

export interface DeviceTarget {
  deviceId: string;
  kind: DeviceKind;
  host: string;
  port: number;
  user: string;
  auth: DeviceAuthConfig;
  labels?: Record<string, string>;
}

export interface DeviceExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** Set true when this call rebuilt the persistent shell (e.g. after timeout/disconnect). */
  shellRebuilt?: boolean;
  /** Which ROS/TROS setup script was sourced on shell startup, if any. */
  sourcedRosSetup?: string | null;
}

export interface RemoteDirEntry {
  name: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  sizeBytes: number;
  mode: number;
}
