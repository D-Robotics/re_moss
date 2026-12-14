import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from 'ssh2';
import {
  buildRosSourceCommand,
  buildShellInit,
  frameShellCommand,
  makeShellSentinel,
  parseShellFrame,
  parseSourcedRosSetup,
  shellQuote,
  stripAnsi,
} from './shell-protocol.js';
import type { DeviceExecResult, DeviceTarget, RemoteDirEntry } from './types.js';

const DEFAULT_CONNECT_TIMEOUT_MS = 12_000;
const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const SHELL_INIT_TIMEOUT_MS = 12_000;

interface PendingShell {
  channel: ClientChannel;
  sentinel: string;
  buffer: string;
  sourcedRosSetup: string | null;
  onData?: () => void;
  closed: boolean;
}

class Mutex {
  private chain: Promise<void> = Promise.resolve();
  async run<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const prev = this.chain;
    this.chain = prev.then(() => next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export async function resolveAuthConfig(target: DeviceTarget): Promise<Partial<ConnectConfig>> {
  const auth = target.auth;
  if (auth.method === 'password') {
    const envVar = auth.passwordEnvVar || 'RE_MOSS_DEVICE_PASSWORD';
    const password = process.env[envVar] ?? (envVar === 'RE_MOSS_DEVICE_PASSWORD' ? process.env.MOSS_DEVICE_PASSWORD : undefined);
    if (!password) {
      throw new Error(
        `Missing password in environment variable ${envVar} for ${target.user}@${target.host}:${target.port}. ` +
          `Export ${envVar} before starting the MCP server (never paste passwords into chat).`,
      );
    }
    return { password };
  }
  if (auth.method === 'private-key') {
    if (!auth.privateKeyPath) {
      throw new Error(`privateKeyPath is required for private-key auth on ${target.deviceId}`);
    }
    const keyPath = expandHome(auth.privateKeyPath);
    const privateKey = await fs.readFile(keyPath);
    const passphrase = auth.passphraseEnvVar ? process.env[auth.passphraseEnvVar] : undefined;
    return passphrase ? { privateKey, passphrase } : { privateKey };
  }
  // ssh-agent
  const agent = process.env.SSH_AUTH_SOCK;
  if (!agent) {
    throw new Error(`SSH_AUTH_SOCK is not set for ssh-agent auth on ${target.deviceId}`);
  }
  return { agent };
}

export class SshDeviceConnection {
  readonly target: DeviceTarget;
  private client: Client | null = null;
  private sftpCache: SFTPWrapper | null = null;
  private shell: PendingShell | null = null;
  private readonly connectLock = new Mutex();
  private readonly shellLock = new Mutex();
  private readonly sftpLock = new Mutex();
  private closed = false;

  constructor(target: DeviceTarget) {
    this.target = target;
  }

  get isConnected(): boolean {
    return this.client !== null && !this.closed;
  }

  get endpoint(): string {
    return `${this.target.user}@${this.target.host}:${this.target.port}`;
  }

  private async ensureClient(): Promise<Client> {
    if (this.client && !this.closed) return this.client;
    return this.connectLock.run(async () => {
      if (this.client && !this.closed) return this.client;
      this.closed = false;
      const authCfg = await resolveAuthConfig(this.target);
      const client = new Client();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          client.destroy();
          reject(new Error(`SSH connect timeout (${DEFAULT_CONNECT_TIMEOUT_MS}ms) to ${this.endpoint}`));
        }, DEFAULT_CONNECT_TIMEOUT_MS);
        client
          .once('ready', () => {
            clearTimeout(timer);
            resolve();
          })
          .once('error', (err) => {
            clearTimeout(timer);
            reject(err);
          })
          .once('close', () => {
            if (this.client === client) {
              this.client = null;
              this.sftpCache = null;
              this.dropShell();
            }
          });
        client.connect({
          host: this.target.host,
          port: this.target.port,
          username: this.target.user,
          readyTimeout: DEFAULT_CONNECT_TIMEOUT_MS,
          keepaliveInterval: 15_000,
          keepaliveCountMax: 3,
          ...authCfg,
        });
      });
      this.client = client;
      return client;
    });
  }

  private dropShell(): void {
    if (!this.shell) return;
    const s = this.shell;
    this.shell = null;
    s.closed = true;
    try {
      s.channel.destroy();
    } catch {
      // ignore
    }
  }

  private async ensureShell(): Promise<{ shell: PendingShell; rebuilt: boolean }> {
    if (this.shell && !this.shell.closed && this.client) {
      return { shell: this.shell, rebuilt: false };
    }
    const client = await this.ensureClient();
    const channel = await new Promise<ClientChannel>((resolve, reject) => {
      client.shell(false, (err, ch) => {
        if (err) reject(err);
        else resolve(ch);
      });
    });

    const sentinel = makeShellSentinel();
    const state: PendingShell = {
      channel,
      sentinel,
      buffer: '',
      sourcedRosSetup: null,
      closed: false,
    };
    channel.on('data', (chunk: Buffer) => {
      state.buffer += chunk.toString('utf8');
      state.onData?.();
    });
    channel.stderr?.on('data', (chunk: Buffer) => {
      state.buffer += chunk.toString('utf8');
      state.onData?.();
    });
    channel.once('close', () => {
      state.closed = true;
      state.onData?.();
      if (this.shell === state) this.shell = null;
    });

    // Initialize clean non-PTY shell and auto-source RDK TROS/ROS2 if present
    await this.runFrameOnShell(state, buildShellInit(), SHELL_INIT_TIMEOUT_MS);
    if (this.target.kind === 'rdk') {
      const rosRes = await this.runFrameOnShell(state, buildRosSourceCommand(), SHELL_INIT_TIMEOUT_MS);
      state.sourcedRosSetup = parseSourcedRosSetup(rosRes.stdout);
    }
    this.shell = state;
    return { shell: state, rebuilt: true };
  }

  private runFrameOnShell(
    state: PendingShell,
    command: string,
    timeoutMs: number,
  ): Promise<{ stdout: string; exitCode: number | null; timedOut: boolean }> {
    if (command.includes(state.sentinel)) {
      return Promise.reject(new Error('Command contains internal frame sentinel'));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        state.onData = undefined;
        fn();
      };
      const tryParse = () => {
        const frame = parseShellFrame(state.buffer, state.sentinel);
        if (frame) {
          state.buffer = frame.rest;
          done(() => resolve({ stdout: frame.stdout, exitCode: frame.exitCode, timedOut: false }));
          return;
        }
        if (state.closed) {
          const partial = state.buffer;
          state.buffer = '';
          done(() => reject(new Error(`Persistent shell closed unexpectedly. Partial output: ${partial.slice(-300)}`)));
        }
      };
      const timer = setTimeout(() => {
        const partial = state.buffer;
        state.buffer = '';
        this.dropShell();
        done(() => resolve({ stdout: partial, exitCode: null, timedOut: true }));
      }, timeoutMs);

      state.onData = tryParse;
      state.channel.write(`${frameShellCommand(command, state.sentinel)}\n`);
      tryParse();
    });
  }

  /** Execute inside the persistent SSH shell (preserves cd, export, ROS env). */
  async execPersistent(
    command: string,
    options: { timeoutMs?: number; stripAnsiCodes?: boolean } = {},
  ): Promise<DeviceExecResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    const doStrip = options.stripAnsiCodes ?? true;
    return this.shellLock.run(async () => {
      const t0 = Date.now();
      const { shell, rebuilt } = await this.ensureShell();
      const res = await this.runFrameOnShell(shell, command, timeoutMs);
      const cleaned = doStrip ? stripAnsi(res.stdout) : res.stdout;
      return {
        stdout: cleaned.trimEnd(),
        stderr: '',
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        durationMs: Date.now() - t0,
        shellRebuilt: rebuilt,
        sourcedRosSetup: shell.sourcedRosSetup,
      };
    });
  }

  /** One-shot SSH exec channel (safe to run concurrently with persistent shell). */
  async execOneShot(
    command: string,
    options: { timeoutMs?: number; stdin?: Buffer } = {},
  ): Promise<DeviceExecResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    const t0 = Date.now();
    const client = await this.ensureClient();
    return new Promise<DeviceExecResult>((resolve, reject) => {
      client.exec(command, (err, stream) => {
        if (err) {
          reject(err);
          return;
        }
        let stdout = '';
        let stderr = '';
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try {
            stream.destroy();
          } catch {
            // ignore
          }
          resolve({
            stdout,
            stderr,
            exitCode: null,
            timedOut: true,
            durationMs: Date.now() - t0,
          });
        }, timeoutMs);

        stream.on('data', (d: Buffer) => {
          stdout += d.toString('utf8');
        });
        stream.stderr.on('data', (d: Buffer) => {
          stderr += d.toString('utf8');
        });
        stream.once('close', (code: number | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({
            stdout,
            stderr,
            exitCode: code,
            timedOut: false,
            durationMs: Date.now() - t0,
          });
        });

        if (options.stdin) {
          stream.end(options.stdin);
        }
      });
    });
  }

  private async ensureSftp(): Promise<SFTPWrapper> {
    if (this.sftpCache && this.client && !this.closed) return this.sftpCache;
    return this.sftpLock.run(async () => {
      if (this.sftpCache && this.client && !this.closed) return this.sftpCache;
      const client = await this.ensureClient();
      const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
        client.sftp((err, wrapper) => {
          if (err) reject(err);
          else resolve(wrapper);
        });
      });
      this.sftpCache = sftp;
      return sftp;
    });
  }

  async stat(remotePath: string): Promise<{ size: number; isDirectory: boolean; isFile: boolean; mode: number }> {
    const sftp = await this.ensureSftp();
    return new Promise((resolve, reject) => {
      sftp.stat(remotePath, (err, stats) => {
        if (err) reject(err);
        else {
          resolve({
            size: stats.size,
            isDirectory: stats.isDirectory(),
            isFile: stats.isFile(),
            mode: stats.mode,
          });
        }
      });
    });
  }

  async readFileBuffer(remotePath: string, maxBytes: number): Promise<{ buffer: Buffer; totalSize: number }> {
    const info = await this.stat(remotePath);
    if (info.isDirectory) {
      throw new Error(`Path is a directory: ${remotePath}`);
    }
    if (info.size > maxBytes) {
      throw new Error(`FILE_TOO_LARGE:${info.size}:${maxBytes}`);
    }
    const sftp = await this.ensureSftp();
    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const stream = sftp.createReadStream(remotePath);
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.once('error', reject);
      stream.once('end', () => resolve(Buffer.concat(chunks)));
    });
    return { buffer, totalSize: info.size };
  }

  async writeFileBuffer(remotePath: string, content: Buffer, createParents = true): Promise<void> {
    if (createParents) {
      const parent = path.posix.dirname(remotePath);
      if (parent && parent !== '/' && parent !== '.') {
        const mk = await this.execOneShot(`mkdir -p ${shellQuote(parent)}`, { timeoutMs: 10_000 });
        if (mk.exitCode !== 0) {
          throw new Error(`Failed to create parent directory ${parent}: ${mk.stderr || mk.stdout}`);
        }
      }
    }
    const sftp = await this.ensureSftp();
    await new Promise<void>((resolve, reject) => {
      const stream = sftp.createWriteStream(remotePath);
      stream.once('error', reject);
      stream.once('close', () => resolve());
      stream.end(content);
    });
  }

  async listDir(remotePath: string): Promise<RemoteDirEntry[]> {
    const sftp = await this.ensureSftp();
    return new Promise((resolve, reject) => {
      sftp.readdir(remotePath, (err, list) => {
        if (err) reject(err);
        else {
          const entries: RemoteDirEntry[] = list.map((item) => {
            const mode = item.attrs.mode ?? 0;
            const fileTypeBits = mode & 0o170000;
            const type: RemoteDirEntry['type'] =
              fileTypeBits === 0o040000
                ? 'dir'
                : fileTypeBits === 0o100000
                  ? 'file'
                  : fileTypeBits === 0o120000
                    ? 'symlink'
                    : 'other';
            return {
              name: item.filename,
              type,
              sizeBytes: item.attrs.size ?? 0,
              mode,
            };
          });
          entries.sort((a, b) => a.name.localeCompare(b.name));
          resolve(entries);
        }
      });
    });
  }

  async uploadFile(localPath: string, remotePath: string, createParents = true): Promise<number> {
    const data = await fs.readFile(localPath);
    await this.writeFileBuffer(remotePath, data, createParents);
    return data.length;
  }

  async downloadFile(remotePath: string, localPath: string, maxBytes = 64 * 1024 * 1024): Promise<number> {
    const { buffer } = await this.readFileBuffer(remotePath, maxBytes);
    await fs.mkdir(path.dirname(path.resolve(localPath)), { recursive: true });
    await fs.writeFile(localPath, buffer);
    return buffer.length;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.dropShell();
    this.sftpCache = null;
    if (this.client) {
      const c = this.client;
      this.client = null;
      try {
        c.end();
      } catch {
        // ignore
      }
    }
  }
}
