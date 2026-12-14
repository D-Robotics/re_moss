import { DeviceRegistry } from '../registry.js';
import { classifyShellCommand } from '../safety.js';
import {
  DEFAULT_MAX_OUTPUT_CHARS,
  ROS_SETUP_CANDIDATES,
  shellQuote,
  stripAnsi,
  truncateOutputWithOverflow,
} from '../shell-protocol.js';

const JOBS_BASE_DIR = '/tmp/re_moss_jobs';

function sanitizeJobId(raw?: string): string {
  if (!raw?.trim()) {
    return `job_${Date.now().toString(36)}`;
  }
  const cleaned = raw.trim();
  if (!/^[a-zA-Z0-9_-]{1,48}$/.test(cleaned)) {
    throw new Error('job_id must match ^[a-zA-Z0-9_-]{1,48}$');
  }
  return cleaned;
}

export interface DeviceProcessInput {
  action: 'start' | 'list' | 'logs' | 'stop';
  device_id?: string;
  job_id?: string;
  command?: string;
  cwd?: string;
  source_ros?: boolean;
  tail_lines?: number;
  wait_ms?: number;
  cleanup?: boolean;
}

export async function handleDeviceProcess(
  registry: DeviceRegistry,
  input: DeviceProcessInput,
): Promise<string> {
  const conn = await registry.getConnection(input.device_id);

  if (input.action === 'list') {
    const cmd = [
      `if [ ! -d ${JOBS_BASE_DIR} ]; then echo "NO_JOBS"; exit 0; fi`,
      `found=0; for d in ${JOBS_BASE_DIR}/*; do`,
      '  [ -d "$d" ] || continue; found=1;',
      '  id=$(basename "$d");',
      '  pgid=$(cat "$d/pgid" 2>/dev/null || echo "");',
      '  rc=$(cat "$d/exit_code" 2>/dev/null || echo "");',
      '  started=$(cat "$d/started_at" 2>/dev/null || echo "?");',
      '  cmdline=$(head -c 140 "$d/command" 2>/dev/null | tr "\\n" " ");',
      '  logsz=$(stat -c "%s" "$d/log" 2>/dev/null || echo 0);',
      '  if [ -n "$pgid" ] && kill -0 -- -"$pgid" 2>/dev/null; then state="running";',
      '  elif [ -n "$rc" ]; then state="exited(code=$rc)";',
      '  else state="stopped"; fi;',
      '  printf "%s\\t%s\\tpgid=%s\\tlog=%sB\\tstarted=%s\\tcmd=%s\\n" "$id" "$state" "${pgid:--}" "$logsz" "$started" "$cmdline";',
      'done; [ "$found" = 1 ] || echo "NO_JOBS"',
    ].join('\n');
    const res = await conn.execOneShot(cmd, { timeoutMs: 10_000 });
    const out = res.stdout.trim();
    if (!out || out === 'NO_JOBS') {
      return `No managed background jobs on ${conn.target.deviceId} (${conn.endpoint}).`;
    }
    return `Managed background jobs on ${conn.target.deviceId} (${conn.endpoint}):\n${out}`;
  }

  if (input.action === 'logs') {
    const jobId = sanitizeJobId(input.job_id);
    if (!input.job_id) return 'Error: device_process(action="logs"): job_id is required.';
    const jobDir = `${JOBS_BASE_DIR}/${jobId}`;
    const tail = Math.min(Math.max(Math.floor(input.tail_lines ?? 80), 1), 1000);
    const cmd = [
      `if [ ! -d ${shellQuote(jobDir)} ]; then echo "JOB_NOT_FOUND"; exit 0; fi`,
      `pgid=$(cat ${shellQuote(`${jobDir}/pgid`)} 2>/dev/null || echo "")`,
      `rc=$(cat ${shellQuote(`${jobDir}/exit_code`)} 2>/dev/null || echo "")`,
      'if [ -n "$pgid" ] && kill -0 -- -"$pgid" 2>/dev/null; then state="running"; elif [ -n "$rc" ]; then state="exited(code=$rc)"; else state="stopped"; fi',
      `logsz=$(stat -c "%s" ${shellQuote(`${jobDir}/log`)} 2>/dev/null || echo 0)`,
      `printf "STATE:%s|PGID:%s|LOG_BYTES:%s\\n" "$state" "\${pgid:--}" "$logsz"`,
      'echo "___LOG___"',
      `tail -n ${tail} ${shellQuote(`${jobDir}/log`)} 2>/dev/null || true`,
    ].join('; ');
    const res = await conn.execOneShot(cmd, { timeoutMs: 10_000 });
    if (res.stdout.trim() === 'JOB_NOT_FOUND') {
      return `Error: job "${jobId}" not found on ${conn.endpoint}. Call device_process(action="list") to see jobs.`;
    }
    const sep = res.stdout.indexOf('___LOG___\n');
    const header = sep >= 0 ? res.stdout.slice(0, sep).trim() : '';
    const rawLog = sep >= 0 ? res.stdout.slice(sep + '___LOG___\n'.length) : res.stdout;
    const cleaned = await truncateOutputWithOverflow(
      stripAnsi(rawLog).trimEnd(),
      `device-process-${jobId}`,
      DEFAULT_MAX_OUTPUT_CHARS,
    );
    return `[job=${jobId} | ${header}]\n${cleaned || '(no log output yet)'}`;
  }

  if (input.action === 'stop') {
    if (!input.job_id) return 'Error: device_process(action="stop"): job_id is required.';
    const jobId = sanitizeJobId(input.job_id);
    const jobDir = `${JOBS_BASE_DIR}/${jobId}`;
    const cmd = [
      `if [ ! -d ${shellQuote(jobDir)} ]; then echo "JOB_NOT_FOUND"; exit 0; fi`,
      `pgid=$(cat ${shellQuote(`${jobDir}/pgid`)} 2>/dev/null || echo "")`,
      'if [ -z "$pgid" ]; then echo "NO_PGID"; exit 0; fi',
      'if ! kill -0 -- -"$pgid" 2>/dev/null; then echo "ALREADY_STOPPED:$pgid"; else',
      '  kill -TERM -- -"$pgid" 2>/dev/null || true',
      '  for _i in 1 2 3 4 5 6 7 8 9 10; do kill -0 -- -"$pgid" 2>/dev/null || break; sleep 0.2; done',
      '  if kill -0 -- -"$pgid" 2>/dev/null; then',
      '    kill -KILL -- -"$pgid" 2>/dev/null || true',
      '    sleep 0.2',
      '    if kill -0 -- -"$pgid" 2>/dev/null; then echo "STOP_FAILED:$pgid"; else echo "KILLED:$pgid"; fi',
      '  else',
      '    echo "TERMINATED:$pgid"',
      '  fi',
      'fi',
      ...(input.cleanup ? [`rm -rf ${shellQuote(jobDir)}`] : []),
    ].join('\n');
    const res = await conn.execOneShot(cmd, { timeoutMs: 12_000 });
    const out = res.stdout.trim();
    if (out === 'JOB_NOT_FOUND') {
      return `Error: job "${jobId}" not found on ${conn.endpoint}.`;
    }
    if (out.startsWith('STOP_FAILED:')) {
      return `Error: failed to stop process group ${out.slice(12)} for job "${jobId}".`;
    }
    const cleanNote = input.cleanup ? ' (job directory removed)' : ` (logs kept at ${jobDir}/log)`;
    return `Stopped job "${jobId}" on ${conn.endpoint} [${out}]${cleanNote}.`;
  }

  // action === 'start'
  const command = input.command?.trim();
  if (!command) {
    return 'Error: device_process(action="start"): command is required.';
  }
  const risk = classifyShellCommand(command, conn.target.user);
  if (risk.tier === 'destructive' || risk.tier === 'sensitive') {
    return (
      `Blocked (${risk.tier} / ${risk.signal}): ${risk.reason}.\n` +
      `Refused to start background job on ${conn.endpoint}.`
    );
  }

  const jobId = sanitizeJobId(input.job_id);
  const jobDir = `${JOBS_BASE_DIR}/${jobId}`;
  const shouldSourceRos = input.source_ros ?? conn.target.kind === 'rdk';
  const waitMs = Math.min(Math.max(Math.floor(input.wait_ms ?? 300), 50), 3000);
  const waitSec = (waitMs / 1000).toFixed(2);

  const rosInit = shouldSourceRos
    ? `for __m in ${ROS_SETUP_CANDIDATES.map((c) => (c.includes('*') ? c : shellQuote(c))).join(' ')}; do [ -f "$__m" ] && . "$__m" >/dev/null 2>&1 && break; done`
    : 'true';
  const cwdLine = input.cwd?.trim() ? `cd ${shellQuote(input.cwd.trim())} || exit 1` : 'true';
  const runnerScript = [
    '#!/usr/bin/env bash',
    'export TERM=dumb LANG=C.UTF-8 LC_ALL=C.UTF-8',
    rosInit,
    cwdLine,
    command,
    '__rc=$?',
    `printf "%s\\n" "$__rc" > ${shellQuote(`${jobDir}/exit_code`)}`,
    'exit "$__rc"',
  ].join('\n');

  const runnerB64 = Buffer.from(runnerScript, 'utf8').toString('base64');
  const cmdB64 = Buffer.from(command, 'utf8').toString('base64');

  const launchCmd = [
    `if [ -f ${shellQuote(`${jobDir}/pgid`)} ]; then`,
    `  old_pgid=$(cat ${shellQuote(`${jobDir}/pgid`)} 2>/dev/null || echo "")`,
    '  if [ -n "$old_pgid" ] && kill -0 -- -"$old_pgid" 2>/dev/null; then echo "JOB_ALREADY_RUNNING:$old_pgid"; exit 0; fi',
    'fi',
    `rm -rf ${shellQuote(jobDir)} && mkdir -p ${shellQuote(jobDir)}`,
    `printf '%s' ${shellQuote(cmdB64)} | base64 -d > ${shellQuote(`${jobDir}/command`)}`,
    `printf '%s' ${shellQuote(runnerB64)} | base64 -d > ${shellQuote(`${jobDir}/run.sh`)}`,
    `chmod +x ${shellQuote(`${jobDir}/run.sh`)}`,
    `date -u +"%Y-%m-%dT%H:%M:%SZ" > ${shellQuote(`${jobDir}/started_at`)}`,
    `setsid bash ${shellQuote(`${jobDir}/run.sh`)} </dev/null >${shellQuote(`${jobDir}/log`)} 2>&1 &`,
    'pid=$!',
    `printf "%s\\n" "$pid" > ${shellQuote(`${jobDir}/pgid`)}`,
    `sleep ${waitSec}`,
    `rc=$(cat ${shellQuote(`${jobDir}/exit_code`)} 2>/dev/null || echo "")`,
    'if kill -0 -- -"$pid" 2>/dev/null; then state="running"; elif [ -n "$rc" ]; then state="exited(code=$rc)"; else state="exited"; fi',
    `printf "STARTED|job=%s|pgid=%s|state=%s|log=%s\\n" ${shellQuote(jobId)} "$pid" "$state" ${shellQuote(`${jobDir}/log`)}`,
    'echo "___INIT_LOG___"',
    `tail -n 30 ${shellQuote(`${jobDir}/log`)} 2>/dev/null || true`,
  ].join('\n');

  const res = await conn.execOneShot(launchCmd, { timeoutMs: 15_000 });
  const out = res.stdout.trim();
  if (out.startsWith('JOB_ALREADY_RUNNING:')) {
    return `Error: job "${jobId}" is already running (pgid=${out.slice(20)}). Stop it first or choose a new job_id.`;
  }
  const sep = res.stdout.indexOf('___INIT_LOG___\n');
  const header = sep >= 0 ? res.stdout.slice(0, sep).trim() : out;
  const initLog = sep >= 0 ? stripAnsi(res.stdout.slice(sep + '___INIT_LOG___\n'.length)).trimEnd() : '';
  return `${header}${initLog ? `\nInitial log:\n${initLog}` : '\n(no log output yet)'}`;
}
