#!/usr/bin/env node
/**
 * End-to-end live MCP stdio regression test against a real RDK X5 / MagicBox.
 * Verifies all 9 tools AND all 9 bug fixes found during white-box stress testing.
 *
 * Usage:
 *   RE_MOSS_DEVICE_PASSWORD=<board-password> node scripts/verify-magicbox.mjs [host]
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');
const HOST = process.argv[2] || process.env.RE_MOSS_DEVICE_HOST || '192.168.127.10';
const REMOTE_ROOT = '/tmp/re_moss_mcp_e2e';
const LOCAL_ROOT = '/tmp/re_moss_mcp_e2e_local';
const TMP_DEVICES_FILE = '/tmp/re_moss_mcp_e2e_devices.json';

await fs.rm(TMP_DEVICES_FILE, { force: true });
await fs.rm(LOCAL_ROOT, { recursive: true, force: true });
await fs.mkdir(path.join(LOCAL_ROOT, '.git'), { recursive: true });
await fs.mkdir(path.join(LOCAL_ROOT, 'node_modules/pkg'), { recursive: true });
await fs.mkdir(path.join(LOCAL_ROOT, 'dir with space'), { recursive: true });
await fs.writeFile(path.join(LOCAL_ROOT, '.git/HEAD'), 'ref: refs/heads/main\n');
await fs.writeFile(path.join(LOCAL_ROOT, 'node_modules/pkg/index.js'), 'export default 1;\n');
await fs.writeFile(path.join(LOCAL_ROOT, 'dir with space', "a'b 中文.txt"), 'val=1\n');
await fs.writeFile(path.join(LOCAL_ROOT, 'bin.dat'), Buffer.from([0x00, 0x01, 0xff, 0x89, 0x50, 0x4e, 0x47]));
await fs.symlink(path.join(LOCAL_ROOT, 'dir with space', "a'b 中文.txt"), path.join(LOCAL_ROOT, 'ext_link.txt'));
await fs.writeFile(
  path.join(LOCAL_ROOT, 'carrier.kicad_sch'),
  '(kicad_sch (version 20230121) (generator eeschema)\n  (global_label "UART1_TX" (at 10 10 0))\n  (global_label "+3V3" (at 10 12 0))\n)\n',
);
await fs.symlink('/etc/hosts', path.join(LOCAL_ROOT, 'escape.kicad_sch'));

const proc = spawn(process.execPath, [path.join(pkgRoot, 'dist', 'index.js')], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: {
    ...process.env,
    RE_MOSS_DEVICES_FILE: TMP_DEVICES_FILE,
    RE_MOSS_DEVICE_PASSWORD: process.env.RE_MOSS_DEVICE_PASSWORD || 'root',
  },
});

let stderrBuf = '';
proc.stderr.on('data', (d) => { stderrBuf += d.toString(); });

const rl = readline.createInterface({ input: proc.stdout });
const pending = new Map();
let nextId = 1;

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id != null && pending.has(msg.id)) {
    const { resolve } = pending.get(msg.id);
    pending.delete(msg.id);
    resolve(msg);
  }
});

function rpc(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`RPC timeout for ${method}`));
    }, 30_000);
    pending.set(id, {
      resolve: (msg) => { clearTimeout(timer); resolve(msg); },
    });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

let passed = 0;
let failed = 0;

async function call(name, args = {}) {
  const t0 = Date.now();
  const res = await rpc('tools/call', { name, arguments: args });
  const text = res.result?.content?.map((c) => c.text ?? '').join('\n') ?? JSON.stringify(res.error);
  return { ms: Date.now() - t0, text, isError: Boolean(res.error || res.result?.isError) };
}

async function check(label, fn) {
  try {
    const info = await fn();
    passed++;
    console.log(`✅ [PASS] ${label}${info ? ` — ${info}` : ''}`);
  } catch (err) {
    failed++;
    console.error(`❌ [FAIL] ${label} — ${err.message}`);
  }
}

try {
  // 0. MCP Handshake + tools/list
  const init = await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'verify-magicbox', version: '0.1.0' },
  });
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const list = await rpc('tools/list', {});
  const names = list.result.tools.map((t) => t.name).sort();
  await check('0. MCP initialize & 10 tools registered', async () => {
    assert.equal(init.result.serverInfo.name, 'rdk-device-mcp');
    assert.deepEqual(names, [
      'device_connect',
      'device_exec',
      'device_file_read',
      'device_file_write',
      'device_fleet_probe',
      'device_list',
      'device_probe',
      'device_process',
      'device_sync',
      'schematic_read',
    ]);
    return `${names.length} tools`;
  });

  // 1. device_connect scan + connect + device_list
  await check('1. device_connect(action="scan") finds board on /24', async () => {
    const subnet = HOST.split('.').slice(0, 3).join('.');
    const r = await call('device_connect', { action: 'scan', subnet });
    assert.ok(r.text.includes(HOST), r.text);
    return `${r.ms}ms`;
  });

  await check('2. device_connect(action="connect") + device_list', async () => {
    const r = await call('device_connect', {
      action: 'connect',
      device_id: 'magicbox-x5',
      host: HOST,
      user: 'root',
      kind: 'rdk',
      password_env: 'RE_MOSS_DEVICE_PASSWORD',
    });
    assert.ok(!r.isError && r.text.includes('Connected to magicbox-x5'), r.text);
    const l = await call('device_list');
    assert.ok(l.text.includes('magicbox-x5 [default]') && l.text.includes('connected'), l.text);
    return `${r.ms}ms`;
  });

  // 2. device_exec: persistent shell + Fix #1 (16K truncation + ~/.re_moss/tmp) + Fix #2 (ANSI strip) + Fix #3 (/userdata/magicbox guard) + concurrency
  await check('3. device_exec persistent shell + TROS auto-source', async () => {
    const r1 = await call('device_exec', { command: `rm -rf ${REMOTE_ROOT} && mkdir -p ${REMOTE_ROOT} && cd ${REMOTE_ROOT} && export E2E_FLAG=yes && pwd` });
    assert.ok(r1.text.includes(REMOTE_ROOT) && r1.text.includes('/opt/tros/humble/setup.bash'), r1.text);
    const r2 = await call('device_exec', { command: 'pwd && echo "FLAG=$E2E_FLAG"' });
    assert.ok(r2.text.includes(REMOTE_ROOT) && r2.text.includes('FLAG=yes'), r2.text);
    return `cold=${r1.ms}ms, warm=${r2.ms}ms`;
  });

  await check('4. Fix #1: huge 1.5MB output capped <= 17K chars + saved to ~/.re_moss/tmp', async () => {
    const r = await call('device_exec', { command: 'yes "0123456789abcdef_中文日志" | head -n 50000' });
    assert.ok(r.text.length < 17_000, `too big: ${r.text.length}`);
    assert.ok(r.text.includes('output truncated') && r.text.includes('.re_moss/tmp/tool-output'), r.text.slice(-300));
    assert.ok(!r.text.includes('.moss/runtime'), 'still referenced .moss');
    return `${r.ms}ms, ${r.text.length} chars`;
  });

  await check('5. Fix #2: ANSI escape codes stripped cleanly', async () => {
    const r = await call('device_exec', { command: 'printf "\\033[31mRED_OK\\033[0m\\n"' });
    assert.equal(r.text, 'RED_OK');
    assert.ok(!r.text.includes('\x1b'));
    return `${r.ms}ms`;
  });

  await check('6. Fix #3: safety blocks rm -rf /userdata/magicbox & rm -rf / & cat /etc/shadow', async () => {
    const b1 = await call('device_exec', { command: 'rm -rf /userdata/magicbox' });
    const b2 = await call('device_exec', { command: 'bash -c "rm -rf /"' });
    const b3 = await call('device_exec', { command: 'cat /etc/shadow' });
    assert.ok(b1.text.startsWith('Blocked (destructive'), b1.text);
    assert.ok(b2.text.startsWith('Blocked (destructive'), b2.text);
    assert.ok(b3.text.startsWith('Blocked (sensitive'), b3.text);
    return 'all 3 blocked locally';
  });

  await check('7. device_exec timeout + auto-rebuild with explicit cwd reset notice', async () => {
    const t = await call('device_exec', { command: 'sleep 4', timeout_ms: 1000 });
    assert.ok(t.isError && t.text.includes('timed out') && t.text.includes('cwd/env will reset'), t.text);
    const rec = await call('device_exec', { command: 'echo RECOVERED_OK && pwd' });
    assert.ok(rec.text.includes('RECOVERED_OK') && rec.text.includes('cwd reset to home'), rec.text);
    return `timeout=${t.ms}ms, rebuild=${rec.ms}ms`;
  });

  await check('8. Concurrency zero cross-talk (4 parallel exec + 2 probe)', async () => {
    const all = await Promise.all([
      ...[0, 1, 2, 3].map((i) =>
        call('device_exec', { command: `sleep 0.${4 - i}; echo "ONLY_TAG_${i}"` }).then((r) => ({ i, r })),
      ),
      call('device_probe', { kind: 'temperature' }),
      call('device_probe', { kind: 'info' }),
    ]);
    for (let k = 0; k < 4; k++) {
      const { i, r } = all[k];
      assert.ok(r.text.includes(`ONLY_TAG_${i}`), r.text);
      for (let j = 0; j < 4; j++) {
        if (j !== i) assert.ok(!r.text.includes(`ONLY_TAG_${j}`), `cross-talk ${i}<-${j}`);
      }
    }
    return '0 cross-talk';
  });

  // 3. device_file_write (Fix #4 auto mkdir + patch mode) & device_file_read (Fix #5 pagination + dir list + binary + sensitive)
  await check('9. Fix #4: device_file_write auto-creates nested parent dir with spaces/quotes/Chinese + patch mode', async () => {
    const p = `${REMOTE_ROOT}/nested space/a'b 中文.txt`;
    const w = await call('device_file_write', { path: p, content: 'alpha=1\nbeta=2\ngamma=3\n' });
    assert.ok(!w.isError && w.text.includes('Wrote'), w.text);
    const pt = await call('device_file_write', { path: p, mode: 'patch', old_text: 'beta=2', new_text: 'beta=200' });
    assert.ok(!pt.isError && pt.text.includes('Patched'), pt.text);
    const rd = await call('device_file_read', { path: p });
    assert.ok(rd.text.includes('beta=200') && rd.text.includes('alpha=1'), rd.text);
    const ls = await call('device_file_read', { path: `${REMOTE_ROOT}/nested space` });
    assert.ok(ls.text.includes("a'b 中文.txt"), ls.text);
    return `write=${w.ms}ms, patch=${pt.ms}ms`;
  });

  await check('10. Fix #5: device_file_read paginates >256KB file with start_line/end_line & tail_lines', async () => {
    const bigPath = `${REMOTE_ROOT}/big.log`;
    await call('device_exec', { command: `seq -f "LOG_LINE_%06g_PADDING_XXXXXXXXXXXXXXXXXXXXXXXXXXXX" 1 8000 > ${bigPath}` });
    const full = await call('device_file_read', { path: bigPath });
    assert.ok(full.isError && full.text.includes('start_line/end_line'), full.text);
    const page = await call('device_file_read', { path: bigPath, start_line: 100, end_line: 105 });
    assert.ok(!page.isError && page.text.includes('LOG_LINE_000100') && page.text.includes('LOG_LINE_000105'), page.text);
    const tail = await call('device_file_read', { path: bigPath, tail_lines: 3 });
    assert.ok(!tail.isError && tail.text.includes('LOG_LINE_008000'), tail.text);
    const bin = await call('device_file_read', { path: '/bin/ls' });
    assert.ok(bin.text.includes('binary file'), bin.text);
    const sec = await call('device_file_read', { path: `${REMOTE_ROOT}/../../etc/shadow` });
    assert.ok(sec.text.startsWith('Blocked (sensitive'), sec.text);
    return `page=${page.ms}ms, tail=${tail.ms}ms`;
  });

  // 4. device_sync (Fix #6: skip symlinks, --no-same-owner, SHA256 same-size diff, download_file)
  await check('11. Fix #6: device_sync skips symlinks, fixes UID (--no-same-owner), detects same-size SHA256 edits, downloads file', async () => {
    const s1 = await call('device_sync', { local_path: LOCAL_ROOT, remote_path: `${REMOTE_ROOT}/synced` });
    assert.ok(!s1.isError && s1.text.includes('skipped_symlinks 2') && s1.text.includes('excluded 2'), s1.text);

    // Check UID is root (NOT macOS 501!)
    const owner = await call('device_exec', { command: `stat -c "%u:%g" ${REMOTE_ROOT}/synced/bin.dat` });
    assert.equal(owner.text.trim(), '0:0', `unexpected owner: ${owner.text}`);

    // Re-sync with 0 changes -> MUST upload 0 files (symlink bug fixed!)
    const s2 = await call('device_sync', { local_path: LOCAL_ROOT, remote_path: `${REMOTE_ROOT}/synced` });
    assert.ok(s2.text.includes('upload 0 file(s)'), s2.text);

    // Same-size edit ("val=1\n" -> "val=9\n", identical 6 bytes!) -> SHA256 MUST detect & upload 1 file!
    await fs.writeFile(path.join(LOCAL_ROOT, 'dir with space', "a'b 中文.txt"), 'val=9\n');
    const s3 = await call('device_sync', { local_path: LOCAL_ROOT, remote_path: `${REMOTE_ROOT}/synced` });
    assert.ok(s3.text.includes('upload 1 file(s)'), s3.text);

    // Single-file download back to host
    const dlPath = path.join(LOCAL_ROOT, 'downloaded_bin.dat');
    const dl = await call('device_sync', { direction: 'download_file', local_path: dlPath, remote_path: `${REMOTE_ROOT}/synced/bin.dat` });
    assert.ok(!dl.isError && dl.text.includes('Downloaded'), dl.text);
    const orig = await fs.readFile(path.join(LOCAL_ROOT, 'bin.dat'));
    const got = await fs.readFile(dlPath);
    assert.deepEqual(got, orig);
    return `init=${s1.ms}ms, zero=${s2.ms}ms, same-size-diff=${s3.ms}ms, dl=${dl.ms}ms`;
  });

  // 5. device_probe (Fix #7: DDR vs CPU thermal, BPU/hrut_somstatus, MagicBox cam-service, /opt/tros/humble + /userdata overlay + RMW) + device_fleet_probe
  await check('12. Fix #7: device_probe fixes thermal/BPU, MagicBox cam-service, TROS/overlay/RMW', async () => {
    const sum = await call('device_probe', { kind: 'summary' });
    assert.ok(sum.text.includes('thermal-ddr') && sum.text.includes('thermal-cpu') && sum.text.includes('bpu0_ratio'), sum.text);

    const res = await call('device_probe', { kind: 'resources' });
    assert.ok(res.text.includes('bpu0:'), res.text);

    const cam = await call('device_probe', { kind: 'cameras' });
    assert.ok(cam.text.includes('cam-service') && !cam.text.includes('vs-vse0_cap0'), cam.text);

    const rob = await call('device_probe', { kind: 'robotics_status' });
    assert.ok(rob.text.includes('/opt/tros/humble/setup.bash'), rob.text);
    assert.ok(rob.text.includes('/userdata/magicbox/app/ros_ws/install/setup.bash'), rob.text);
    assert.ok(rob.text.includes('rmw_fastrtps_cpp'), rob.text);
    assert.ok(rob.text.includes('pid=') && rob.text.includes('audio_io'), `missed live ROS process: ${rob.text}`);
    assert.ok(!rob.text.includes('grep -E'), 'self-matched grep!');

    const flt = await call('device_fleet_probe', { kind: 'info' });
    assert.ok(flt.text.includes('1/1 passed') && flt.text.includes('RDK X5'), flt.text);
    return `summary=${sum.ms}ms, cam=${cam.ms}ms, ros=${rob.ms}ms, fleet=${flt.ms}ms`;
  });

  // 6. schematic_read (Fix #8: standalone + symlink escape blocked)
  await check('13. Fix #8: schematic_read parses KiCad & blocks symlink/traversal escape', async () => {
    const ok = await call('schematic_read', { path: 'carrier.kicad_sch', workspace_dir: LOCAL_ROOT });
    assert.ok(!ok.isError && ok.text.includes('UART1_TX') && ok.text.includes('+3V3'), ok.text);
    const esc = await call('schematic_read', { path: 'escape.kicad_sch', workspace_dir: LOCAL_ROOT });
    assert.ok(esc.isError && esc.text.includes('E_OUTSIDE_WORKSPACE'), esc.text);
    return `${ok.ms}ms`;
  });

  // 7. device_process (10th tool: setsid background job lifecycle + child process-group kill + ANSI strip + safety)
  await check('14. device_process start/list/logs/stop kills full child process group cleanly', async () => {
    const marker = `REMOSS_BG_CHILD_${Date.now()}`;
    const start = await call('device_process', {
      action: 'start',
      job_id: 'e2e_bg',
      source_ros: false,
      wait_ms: 400,
      command: `printf "\\033[32mBG_HEARTBEAT_OK\\033[0m\\n"; bash -c 'exec -a ${marker} sleep 60' & wait`,
    });
    assert.ok(!start.isError && start.text.includes('state=running') && start.text.includes('BG_HEARTBEAT_OK'), start.text);
    assert.ok(!start.text.includes('\x1b'), 'ANSI leaked in start initial log');

    const dup = await call('device_process', { action: 'start', job_id: 'e2e_bg', source_ros: false, command: 'sleep 5' });
    assert.ok(dup.isError && dup.text.includes('already running'), dup.text);

    const ls = await call('device_process', { action: 'list' });
    assert.ok(ls.text.includes('e2e_bg') && ls.text.includes('running'), ls.text);

    const lg = await call('device_process', { action: 'logs', job_id: 'e2e_bg', tail_lines: 20 });
    assert.ok(lg.text.includes('STATE:running') && lg.text.includes('BG_HEARTBEAT_OK') && !lg.text.includes('\x1b'), lg.text);

    const st = await call('device_process', { action: 'stop', job_id: 'e2e_bg', cleanup: true });
    assert.ok(!st.isError && (st.text.includes('TERMINATED:') || st.text.includes('KILLED:')), st.text);

    // Verify ZERO orphan child process left on board
    const orphan = await call('device_exec', { command: `ps -eo pid,args | grep "[${marker[0]}]${marker.slice(1)}" || echo ZERO_ORPHANS` });
    assert.ok(orphan.text.includes('ZERO_ORPHANS'), `orphan left behind: ${orphan.text}`);
    return `start=${start.ms}ms, logs=${lg.ms}ms, stop=${st.ms}ms, 0 orphans`;
  });

  await check('15. device_process safety block & immediate fast-fail detection', async () => {
    const blk = await call('device_process', { action: 'start', job_id: 'e2e_bad', command: 'rm -rf /userdata/magicbox' });
    assert.ok(blk.text.startsWith('Blocked (destructive'), blk.text);

    const ff = await call('device_process', {
      action: 'start',
      job_id: 'e2e_fastfail',
      source_ros: false,
      wait_ms: 400,
      command: 'nonexistent_binary_xyz_12345',
    });
    assert.ok(ff.text.includes('exited(code=127)'), ff.text);
    await call('device_process', { action: 'stop', job_id: 'e2e_fastfail', cleanup: true });
    return 'blocked + fast-fail code=127 detected';
  });

  // Cleanup board & remove temp registry
  await call('device_exec', { command: `rm -rf ${REMOTE_ROOT}` });
  console.log(`\n========== SUMMARY: ${passed} passed, ${failed} failed ==========`);
  if (failed > 0) process.exitCode = 1;
} finally {
  proc.kill();
  await fs.rm(LOCAL_ROOT, { recursive: true, force: true });
  await fs.rm(TMP_DEVICES_FILE, { force: true });
  if (stderrBuf.trim()) console.error('[MCP STDERR]:', stderrBuf.slice(0, 600));
}
