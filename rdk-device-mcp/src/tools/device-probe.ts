import { DeviceRegistry } from '../registry.js';
import type { SshDeviceConnection } from '../ssh-connection.js';

export type ProbeKind =
  | 'summary'
  | 'info'
  | 'resources'
  | 'temperature'
  | 'network'
  | 'processes'
  | 'cameras'
  | 'robotics_status';

const PROBE_SCRIPTS: Record<ProbeKind, string> = {
  summary: [
    'echo "=== Board ==="',
    'echo "hostname: $(hostname 2>/dev/null)"',
    'echo "os: $(grep ^PRETTY_NAME= /etc/os-release 2>/dev/null | cut -d= -f2- | tr -d \'"\')"',
    'echo "kernel: $(uname -r) ($(uname -m))"',
    'echo "model: $(tr -d "\\0" < /sys/firmware/devicetree/base/model 2>/dev/null || echo unknown)"',
    'echo "firmware: $(cat /etc/version 2>/dev/null || echo unknown)"',
    'echo "uptime: $(uptime 2>/dev/null)"',
    'echo "=== Memory & Disk ==="',
    'free -h 2>/dev/null | head -n 2',
    'df -h / 2>/dev/null',
    'echo "=== Thermals & BPU ==="',
    'for z in /sys/class/thermal/thermal_zone*; do [ -r "$z/temp" ] || continue; t=$(cat "$z/type" 2>/dev/null || basename "$z"); v=$(cat "$z/temp" 2>/dev/null); awk -v z="$(basename "$z")" -v t="$t" -v v="$v" \'BEGIN{printf "  %s (%s): %.1f°C\\n", z, t, v/1000}\'; done',
    'BPU_FOUND=0; for p in /sys/devices/system/bpu/bpu*/ratio; do [ -r "$p" ] || continue; BPU_FOUND=1; core=${p%/ratio}; core=${core##*/}; echo "  ${core}_ratio: $(cat "$p" 2>/dev/null)%"; done; [ "$BPU_FOUND" = 1 ] || echo "  bpu: N/A"',
    'echo "=== IPv4 ==="',
    'ip -o -4 addr show 2>/dev/null | awk \'{print "  "$2": "$4}\'',
  ].join('; '),

  info: [
    'echo "hostname: $(hostname 2>/dev/null)"',
    'echo "os: $(grep ^PRETTY_NAME= /etc/os-release 2>/dev/null | cut -d= -f2- | tr -d \'"\')"',
    'echo "kernel: $(uname -r) | arch: $(uname -m)"',
    'echo "board: $(tr -d "\\0" < /sys/firmware/devicetree/base/model 2>/dev/null || echo unknown)"',
    'echo "board_id: $(cat /sys/class/socinfo/board_id 2>/dev/null || echo N/A) | firmware: $(cat /etc/version 2>/dev/null || echo N/A)"',
    'echo "cpu_cores: $(nproc 2>/dev/null)"',
    'free -h 2>/dev/null | awk \'NR==2{print "memory: "$2" total / "$7" available"}\'',
    'echo "uptime: $(uptime 2>/dev/null)"',
  ].join('; '),

  resources: [
    'echo "=== Memory ==="',
    'free -h 2>/dev/null',
    'echo "=== Disk ==="',
    'df -h -x tmpfs -x devtmpfs 2>/dev/null || df -h /',
    'echo "=== RDK SoC / BPU (hrut_somstatus) ==="',
    'if command -v hrut_somstatus >/dev/null 2>&1; then timeout 4 hrut_somstatus 2>/dev/null | head -n 30; else for p in /sys/devices/system/bpu/bpu*/ratio; do [ -r "$p" ] || continue; core=${p%/ratio}; echo "${core##*/} ratio: $(cat "$p")%"; done; fi',
  ].join('; '),

  temperature: [
    'echo "=== Thermal Zones ==="',
    'for z in /sys/class/thermal/thermal_zone*; do [ -r "$z/temp" ] || continue; t=$(cat "$z/type" 2>/dev/null || basename "$z"); v=$(cat "$z/temp" 2>/dev/null); awk -v z="$(basename "$z")" -v t="$t" -v v="$v" \'BEGIN{printf "  %s (%s): %.1f°C\\n", z, t, v/1000}\'; done',
    'if command -v hrut_somstatus >/dev/null 2>&1; then echo "=== hrut_somstatus temperature ==="; timeout 4 hrut_somstatus 2>/dev/null | awk \'/temperature-->/{f=1} /frequency-->/{f=0} f\'; fi',
  ].join('; '),

  network: [
    'echo "=== Interfaces ==="',
    'ip -br addr show 2>/dev/null || ip -o -4 addr show 2>/dev/null',
    'echo "=== Routes ==="',
    'ip route show 2>/dev/null | head -n 10',
  ].join('; '),

  processes:
    'ps -eo pid,user,%cpu,%mem,rss,args --sort=-%cpu 2>/dev/null | head -n 26',

  // Fix #7: distinguish USB V4L2, RDK MIPI cam-service, v4l-subdev, and I2C presence
  // WITHOUT dumping 40+ noisy /sys/class/vps internal pipeline nodes!
  cameras: [
    'echo "=== USB / V4L2 video nodes ==="',
    'if ls /dev/video* >/dev/null 2>&1; then for d in /dev/video*; do name=$(cat "/sys/class/video4linux/$(basename "$d")/name" 2>/dev/null || echo unknown); echo "  $d ($name)"; done; else echo "  none (/dev/video* absent)"; fi',
    'echo "=== USB camera hints (lsusb) ==="',
    '(command -v lsusb >/dev/null 2>&1 && lsusb | grep -Ei "camera|video|webcam|uvc|realsense|orbbec" || echo "  none") | head -n 10',
    'echo "=== RDK MIPI / Hobot camera stack ==="',
    'cam_ps=$(ps -eo pid,args | awk -v me="$$" \'$1 != me && $0 !~ /awk -v me|=== RDK MIPI/ && ($0 ~ /cam-service|hobot_usb_cam|mipi_cam/)\' | head -n 5 || true); if [ -n "$cam_ps" ]; then echo "  active_service:"; printf "%s\\n" "$cam_ps" | sed "s/^/    /"; else echo "  active_service: none"; fi',
    'if ls /dev/v4l-subdev* >/dev/null 2>&1; then ls /dev/v4l-subdev* | sed "s/^/  subdev: /"; else echo "  v4l_subdev: none"; fi',
    'echo "  i2c_buses: $(ls /dev/i2c-* 2>/dev/null | tr "\\n" " " || echo none)"',
    'echo "  note: RDK MIPI sensors often run via hobot cam-service/VPS rather than /dev/video*; verify live frames via cam-service or i2cdetect."',
  ].join('; '),

  // Fix #7 + Trace-fix: detect real /opt/tros/*/setup.bash, custom overlays, RMW_IMPLEMENTATION,
  // and live ROS processes (including --ros-args) with their actual /proc/<pid>/environ RMW/DOMAIN_ID.
  robotics_status: [
    'echo "=== ROS / TROS installations ==="',
    'found_setup=0; for s in /opt/tros/*/setup.bash /opt/tros/setup.bash /opt/ros/*/setup.bash; do [ -f "$s" ] || continue; found_setup=1; echo "  system: $s"; done; [ "$found_setup" = 1 ] || echo "  system: none"',
    'echo "=== Custom workspaces (overlays) ==="',
    'found_ws=0; for ws in /userdata/*/app/ros_ws/install/setup.bash /userdata/*/ros_ws/install/setup.bash /userdata/*/ros2_ws/install/setup.bash /root/ros2_ws/install/setup.bash /root/*/install/setup.bash /home/*/ros2_ws/install/setup.bash; do [ -f "$ws" ] || continue; found_ws=1; echo "  overlay: $ws"; done; [ "$found_ws" = 1 ] || echo "  overlay: none"',
    'echo "=== Detected RMW_IMPLEMENTATION hints (launch scripts) ==="',
    'grep -h "RMW_IMPLEMENTATION=" /userdata/*/launch/*.sh /etc/profile.d/*.sh 2>/dev/null | head -n 5 || echo "  default (none found in launch scripts)"',
    'echo "=== Running ROS processes (with live env) ==="',
    'ros_ps=$(ps -eo pid,args | awk -v me="$$" \'$1 != me && $0 !~ /awk -v me|=== ROS/ && ($0 ~ /ros2 |\\/ros_ws\\/|\\/opt\\/tros\\/|\\/opt\\/ros\\/|--ros-args/)\' | head -n 10 || true); if [ -n "$ros_ps" ]; then printf "%s\\n" "$ros_ps" | while read -r pid rest; do env_line=$(tr "\\0" "\\n" < "/proc/$pid/environ" 2>/dev/null | grep -E "^(ROS_DISTRO|RMW_IMPLEMENTATION|ROS_DOMAIN_ID|ROS_LOCALHOST_ONLY)=" | tr "\\n" " " || true); echo "  pid=$pid env=[${env_line% }] cmd=$rest"; done; else echo "  none"; fi',
  ].join('; '),
};

export async function runProbeOnConnection(
  conn: SshDeviceConnection,
  kind: ProbeKind,
  timeoutMs = 12_000,
): Promise<string> {
  const script = PROBE_SCRIPTS[kind];
  const res = await conn.execOneShot(script, { timeoutMs });
  if (res.timedOut) {
    return `Error: device_probe(${kind}) timed out after ${timeoutMs}ms on ${conn.endpoint}`;
  }
  const observedAt = new Date().toISOString();
  const body = (res.stdout || res.stderr || '(no output)').trimEnd();
  return `[device_probe:${kind} @ ${conn.target.deviceId} (${conn.endpoint}) | observed_at=${observedAt}]\n${body}`;
}

export interface DeviceProbeInput {
  kind?: ProbeKind;
  device_id?: string;
}

export async function handleDeviceProbe(
  registry: DeviceRegistry,
  input: DeviceProbeInput,
): Promise<string> {
  const kind: ProbeKind = input.kind ?? 'summary';
  const conn = await registry.getConnection(input.device_id);
  return runProbeOnConnection(conn, kind);
}

export interface DeviceFleetProbeInput {
  device_ids?: string[];
  kind?: ProbeKind;
  concurrency?: number;
}

export async function handleDeviceFleetProbe(
  registry: DeviceRegistry,
  input: DeviceFleetProbeInput,
): Promise<string> {
  const kind: ProbeKind = input.kind ?? 'summary';
  const { targets } = await registry.listTargets();
  const selected =
    input.device_ids && input.device_ids.length > 0
      ? targets.filter((t) => input.device_ids!.includes(t.deviceId) || input.device_ids!.includes(t.host))
      : targets;

  if (selected.length === 0) {
    return 'Error: device_fleet_probe: no matching devices found. Call device_list to inspect configured devices.';
  }

  const concurrency = Math.min(Math.max(input.concurrency ?? 4, 1), 8);
  const results: Array<{ deviceId: string; status: 'pass' | 'fail'; output: string; durationMs: number }> =
    new Array(selected.length);
  let cursor = 0;

  const worker = async () => {
    for (;;) {
      const idx = cursor++;
      if (idx >= selected.length) return;
      const target = selected[idx];
      const t0 = Date.now();
      try {
        const conn = await registry.getConnection(target.deviceId);
        const output = await runProbeOnConnection(conn, kind, 12_000);
        const ok = !output.startsWith('Error:');
        results[idx] = {
          deviceId: target.deviceId,
          status: ok ? 'pass' : 'fail',
          output,
          durationMs: Date.now() - t0,
        };
      } catch (err) {
        results[idx] = {
          deviceId: target.deviceId,
          status: 'fail',
          output: `Error: ${err instanceof Error ? err.message : String(err)}`,
          durationMs: Date.now() - t0,
        };
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, () => worker()));

  const passed = results.filter((r) => r.status === 'pass').length;
  const header = `Fleet probe (${kind}): ${passed}/${results.length} passed`;
  const sections = results.map(
    (r) => `\n--- ${r.deviceId} [${r.status.toUpperCase()} · ${r.durationMs}ms] ---\n${r.output}`,
  );
  return header + sections.join('\n');
}
