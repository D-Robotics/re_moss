#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { DeviceRegistry } from './registry.js';
import { handleDeviceConnect, handleDeviceList } from './tools/device-manage.js';
import { handleDeviceExec } from './tools/device-exec.js';
import { handleDeviceFileRead, handleDeviceFileWrite } from './tools/device-files.js';
import { handleDeviceSync } from './tools/device-sync.js';
import { handleDeviceFleetProbe, handleDeviceProbe } from './tools/device-probe.js';
import { handleDeviceProcess } from './tools/device-process.js';
import { handleSchematicRead } from './tools/schematic-read.js';

const registry = new DeviceRegistry();

const server = new McpServer({
  name: 'rdk-device-mcp',
  version: '0.1.0',
});

function wrapText(fn: () => Promise<string>) {
  return async () => {
    try {
      const text = await fn();
      const isError = text.startsWith('Error:') || text.startsWith('Error (');
      return { content: [{ type: 'text' as const, text }], ...(isError ? { isError: true } : {}) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: 'text' as const, text: `Error: ${msg}` }], isError: true };
    }
  };
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const MUTATING_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
};

// 1. device_list
server.tool(
  'device_list',
  'List configured RDK / Linux devices, default target, auth method reference, and live SSH connection status.',
  {},
  READ_ONLY_ANNOTATIONS,
  async () => wrapText(() => handleDeviceList(registry))(),
);

// 2. device_connect
server.tool(
  'device_connect',
  'Connect, switch, remove, or LAN-scan (/24 port 22) RDK / Linux devices. Credentials are referenced by env var name or private key path — never pass plaintext passwords.',
  {
    action: z.enum(['connect', 'switch', 'remove', 'scan']).describe('Operation to perform'),
    device_id: z.string().optional().describe('Logical device ID (e.g. "rdk-x5")'),
    host: z.string().optional().describe('Device IP or hostname (for action="connect")'),
    port: z.number().int().min(1).max(65535).optional().describe('SSH port (default 22)'),
    user: z.string().optional().describe('SSH username (default "root")'),
    kind: z.enum(['rdk', 'linux']).optional().describe('Device kind (default "rdk")'),
    auth_method: z.enum(['password', 'private-key', 'ssh-agent']).optional(),
    password_env: z.string().optional().describe('Env var name holding password (default RE_MOSS_DEVICE_PASSWORD)'),
    private_key_path: z.string().optional().describe('Path to SSH private key file'),
    subnet: z.string().optional().describe('Optional /24 prefix for action="scan", e.g. "192.168.127"'),
    persist: z.boolean().optional().describe('Persist device config to ~/.re_moss/devices.json (default true)'),
  },
  MUTATING_ANNOTATIONS,
  async (args) => wrapText(() => handleDeviceConnect(registry, args))(),
);

// 3. device_exec
server.tool(
  'device_exec',
  'Execute a shell command on the target device inside a persistent SSH shell (preserves cd, export, and sourced TROS/ROS2 environment). Strips ANSI codes, caps output at 16K chars with overflow saved locally, and hard-blocks destructive system/userdata commands.',
  {
    command: z.string().min(1).describe('Shell command to execute on the device'),
    device_id: z.string().optional().describe('Target device ID (defaults to active device)'),
    timeout_ms: z.number().int().min(500).max(300_000).optional().describe('Timeout in ms (default 30000)'),
    max_output_chars: z.number().int().min(1000).max(80_000).optional().describe('Max returned chars (default 16000)'),
    strip_ansi: z.boolean().optional().describe('Strip ANSI color sequences (default true)'),
  },
  MUTATING_ANNOTATIONS,
  async (args) => wrapText(() => handleDeviceExec(registry, args))(),
);

// 4. device_file_read
server.tool(
  'device_file_read',
  'Read a file or list a directory on the target device. Supports line-range pagination (start_line/end_line/tail_lines) for large logs >256KB, suppresses binary files, and blocks sensitive credential reads.',
  {
    path: z.string().min(1).describe('Absolute path on the device (file or directory)'),
    device_id: z.string().optional(),
    start_line: z.number().int().min(1).optional().describe('1-based start line for paginated read'),
    end_line: z.number().int().min(1).optional().describe('1-based end line (inclusive)'),
    tail_lines: z.number().int().min(1).max(2000).optional().describe('Read only the last N lines'),
    max_bytes: z.number().int().min(1024).max(4_194_304).optional().describe('Direct read byte cap (default 262144)'),
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => wrapText(() => handleDeviceFileRead(registry, args))(),
);

// 5. device_file_write
server.tool(
  'device_file_write',
  'Write or patch a text file on the target device. Auto-creates parent directories by default, supports mode="patch" for targeted exact replacements without rewriting whole files, and blocks protected system paths.',
  {
    path: z.string().min(1).describe('Absolute remote file path'),
    device_id: z.string().optional(),
    mode: z.enum(['write', 'patch']).optional().describe('"write" (default) or "patch"'),
    content: z.string().optional().describe('Full file content when mode="write"'),
    old_text: z.string().optional().describe('Exact text to replace when mode="patch"'),
    new_text: z.string().optional().describe('Replacement text when mode="patch"'),
    replace_all: z.boolean().optional().describe('Replace all occurrences when mode="patch"'),
    create_parents: z.boolean().optional().describe('Auto-create parent directories (default true)'),
  },
  MUTATING_ANNOTATIONS,
  async (args) => wrapText(() => handleDeviceFileWrite(registry, args))(),
);

// 6. device_sync
server.tool(
  'device_sync',
  'Transfer files between host and device: SHA256-aware incremental directory sync (skips symlinks safely, extracts with --no-same-owner, excludes .git/node_modules), single-file upload, or single-file download.',
  {
    direction: z.enum(['upload_dir', 'upload_file', 'download_file']).optional().describe('Default "upload_dir"'),
    local_path: z.string().min(1).describe('Local host file or directory path'),
    remote_path: z.string().min(1).describe('Remote device file or directory path'),
    device_id: z.string().optional(),
    excludes: z.array(z.string()).optional().describe('Override default exclude rules for upload_dir'),
    delete_removed: z.boolean().optional().describe('Mirror mode: delete remote-only files (default false)'),
    dereference_symlinks: z.boolean().optional().describe('Follow symlinks instead of skipping them (default false)'),
    dry_run: z.boolean().optional().describe('Preview sync plan without transferring'),
  },
  MUTATING_ANNOTATIONS,
  async (args) => wrapText(() => handleDeviceSync(registry, args))(),
);

// 7. device_probe
server.tool(
  'device_probe',
  'Read-only structured board diagnostics for RDK/Linux: summary (board/OS/memory/disk/thermals/BPU/IPv4), info, resources (incl. RDK hrut_somstatus/BPU), temperature (DDR vs CPU thermal zones), network, processes, cameras (USB + RDK cam-service/MIPI), or robotics_status (TROS/ROS2 overlays, running ROS processes & live /proc/<pid>/environ RMW/DOMAIN_ID).',
  {
    kind: z
      .enum(['summary', 'info', 'resources', 'temperature', 'network', 'processes', 'cameras', 'robotics_status'])
      .optional()
      .describe('Probe kind (default "summary")'),
    device_id: z.string().optional(),
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => wrapText(() => handleDeviceProbe(registry, args))(),
);

// 8. device_fleet_probe
server.tool(
  'device_fleet_probe',
  'Run a bounded-concurrency read-only probe across multiple configured devices.',
  {
    device_ids: z.array(z.string()).optional().describe('Subset of device IDs/hosts (default: all configured)'),
    kind: z
      .enum(['summary', 'info', 'resources', 'temperature', 'network', 'processes', 'cameras', 'robotics_status'])
      .optional()
      .describe('Probe kind (default "summary")'),
    concurrency: z.number().int().min(1).max(8).optional().describe('Max concurrent SSH probes (default 4)'),
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => wrapText(() => handleDeviceFleetProbe(registry, args))(),
);

// 9. schematic_read
server.tool(
  'schematic_read',
  'Read-only local hardware schematic parser (KiCad .kicad_sch/.kicad_net, SVG, PDF text layer). Enforces workspace sandbox and 8MB cap; returns structured components, nets, power rails, key IOs, and explicit gaps to prevent pin hallucination.',
  {
    path: z.string().min(1).describe('Path to schematic file inside workspace_dir'),
    workspace_dir: z.string().optional().describe('Allowed workspace root (defaults to process cwd)'),
    dialect: z.enum(['auto', 'kicad', 'pdf', 'svg', 'image']).optional(),
    focus: z.enum(['all', 'power', 'io', 'nets']).optional(),
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => wrapText(() => handleSchematicRead(args))(),
);

// 10. device_process
server.tool(
  'device_process',
  'Manage long-running background jobs on the target device (e.g. ros2 launch, inference servers, web demos): start in an isolated setsid process group (never blocks SSH), list jobs, tail ANSI-stripped logs, and stop the entire process group cleanly without leaving orphan child processes.',
  {
    action: z.enum(['start', 'list', 'logs', 'stop']).describe('Background job action'),
    device_id: z.string().optional(),
    job_id: z.string().optional().describe('Job identifier matching ^[a-zA-Z0-9_-]{1,48}$ (required for logs/stop; optional for start)'),
    command: z.string().optional().describe('Command to launch (required for action="start")'),
    cwd: z.string().optional().describe('Optional working directory on the device (for action="start")'),
    source_ros: z.boolean().optional().describe('Auto-source TROS/ROS2 before launch (default true on rdk)'),
    tail_lines: z.number().int().min(1).max(1000).optional().describe('Number of log lines to return (for action="logs", default 80)'),
    wait_ms: z.number().int().min(50).max(3000).optional().describe('Initial wait to catch immediate startup failures (for action="start", default 300)'),
    cleanup: z.boolean().optional().describe('Remove job metadata/log directory after stop (default false)'),
  },
  MUTATING_ANNOTATIONS,
  async (args) => wrapText(() => handleDeviceProcess(registry, args))(),
);

async function shutdown() {
  await registry.closeAll();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

const transport = new StdioServerTransport();
await server.connect(transport);
