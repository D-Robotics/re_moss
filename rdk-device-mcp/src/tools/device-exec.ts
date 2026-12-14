import { DeviceRegistry } from '../registry.js';
import { classifyShellCommand } from '../safety.js';
import { DEFAULT_MAX_OUTPUT_CHARS, truncateOutputWithOverflow } from '../shell-protocol.js';

export interface DeviceExecInput {
  command: string;
  device_id?: string;
  timeout_ms?: number;
  max_output_chars?: number;
  strip_ansi?: boolean;
}

export async function handleDeviceExec(
  registry: DeviceRegistry,
  input: DeviceExecInput,
): Promise<string> {
  const command = input.command.trim();
  if (!command) {
    return 'Error: device_exec: command cannot be empty.';
  }

  const conn = await registry.getConnection(input.device_id);
  const risk = classifyShellCommand(command, conn.target.user);
  if (risk.tier === 'destructive' || risk.tier === 'sensitive') {
    return (
      `Blocked (${risk.tier} / ${risk.signal}): ${risk.reason}.\n` +
      `Refused to execute on ${conn.endpoint} without explicit human override outside the agent.`
    );
  }

  const timeoutMs = Math.min(Math.max(input.timeout_ms ?? 30_000, 500), 300_000);
  const res = await conn.execPersistent(command, {
    timeoutMs,
    stripAnsiCodes: input.strip_ansi ?? true,
  });

  const maxChars = Math.min(Math.max(input.max_output_chars ?? DEFAULT_MAX_OUTPUT_CHARS, 1000), 80_000);
  const body = await truncateOutputWithOverflow(res.stdout, 'device-exec', maxChars);

  const notes: string[] = [];
  if (res.shellRebuilt) {
    notes.push(
      `[shell initialized${res.sourcedRosSetup ? `; sourced ${res.sourcedRosSetup}` : ''}; cwd reset to home]`,
    );
  }

  if (res.timedOut) {
    const partial = body ? `\nPartial output:\n${body}` : '\n(no output before timeout)';
    return (
      `Error: device_exec timed out after ${timeoutMs}ms on ${conn.endpoint}.${partial}\n` +
      `Note: the persistent shell was terminated and will auto-rebuild on the next call (cwd/env will reset). ` +
      `Raise timeout_ms or run long-lived jobs in background with nohup.`
    );
  }

  const prefix = res.exitCode !== 0 ? `exit_code: ${res.exitCode}\n` : '';
  const suffix = notes.length ? `\n\n${notes.join('\n')}` : '';
  return `${prefix}${body || '(no output)'}${suffix}`;
}
