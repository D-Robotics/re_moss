---
name: rdk-board-diagnostics
description: Fast, board-agnostic diagnostics on connected RDK/Linux robotics boards (X3/X5/S100/S600) — structured health check, ROS2/TROS live graph & RMW troubleshooting, MIPI/V4L2 camera verification, and preinstalled BPU model inspection. Do not use for local coding or host-only tasks.
metadata:
  short-description: Fast board-agnostic RDK/ROS2/camera/BPU diagnostics
---

# RDK Board Diagnostics (Board-Agnostic)

Use this workflow when inspecting health, ROS2/TROS graphs, cameras, or preinstalled BPU models on any connected RDK or Linux robotics board.

## 1. Minimal-Call Board Health Check
- Call `device_probe(kind="summary")` first—it already reports board model, OS, kernel, firmware, uptime, memory, root disk, all thermal zones (with sensor labels), BPU ratio, and IPv4 addresses.
- Only add non-overlapping probes required by the user's question:
  - `device_probe(kind="cameras")` for USB/V4L2 and RDK MIPI camera services.
  - `device_probe(kind="robotics_status")` for ROS/TROS installations, overlays, and live ROS processes with their `/proc/<pid>/environ` settings.
  - `device_probe(kind="resources")` when detailed SoC/BPU/DDR frequencies (`hrut_somstatus`) or all mount points are needed.
- Avoid redundant calls to `info`, `temperature`, and `network` right after `summary` unless deeper detail is specifically needed.

## 2. Fast ROS2 / TROS Live Graph Diagnosis
- Start with `device_probe(kind="robotics_status")` to see detected system setups (`/opt/tros/*/setup.bash`, `/opt/ros/*/setup.bash`), custom overlay workspaces, and running ROS processes with their live `RMW_IMPLEMENTATION` and `ROS_DOMAIN_ID`.
- Run graph inspection in **one** subshell via `device_exec` so the persistent shell stays clean:
  ```bash
  (
    source <detected_system_setup>
    [ -f <detected_overlay_setup> ] && source <detected_overlay_setup>
    # Match the running ROS process's RMW_IMPLEMENTATION / ROS_DOMAIN_ID if reported
    timeout 8s ros2 node list --no-daemon --spin-time 2
    timeout 8s ros2 topic list -t --no-daemon --spin-time 2
  )
  ```
- Only probe an alternate RMW (`rmw_fastrtps_cpp` vs `rmw_cyclonedds_cpp`) if the live-process RMW returns empty while ROS processes are running.
- Never run continuous `ros2 topic echo` or `ros2 launch` in `device_exec`; use `device_process` for any long-running node or capture.

## 3. Camera Stack Verification (V4L2 vs RDK MIPI)
- Absence of `/dev/video*` does **not** mean no camera on RDK boards: MIPI sensors frequently run through Hobot camera services / VPS pipelines.
- When `device_probe(kind="cameras")` shows an active MIPI camera service without `/dev/video*`, inspect `/sys/class/vps/flow/fps` and `/sys/class/vps/mipi_host*/status/info` (when present) to verify active streaming vs idle pipeline state, and report observed facts only.

## 4. Preinstalled BPU Model Discovery & Read-Only Check
- Search standard RDK model locations first before ever scanning the full filesystem:
  ```bash
  find /opt/hobot/model /app /opt/tros /userdata -maxdepth 5 -type f \( -iname '*.bin' -o -iname '*.hbm' \) -printf '%s\t%p\n' 2>/dev/null | sort -n | head -n 30
  ```
- Prefer paths matching the detected board architecture (e.g., `/opt/hobot/model/x5/` on X5); TROS directories may bundle legacy models compiled for other SoCs (such as `bernoulli2` for X3/J3). If `hrt_model_exec` reports an architecture mismatch (`hbDNNInitializeFromFiles` error), pick a board-matched model instead.
- Confirm board-specific `hrt_model_exec` flags via `rdk-docs` (`search_docs` / `get_page`) when needed (`.bin` on X-series, `.hbm` on S-series), then run read-only `hrt_model_exec model_info --model_file=<path>` without stopping existing board services.
- For sustained `perf` benchmarks or inference pipelines, use `device_process` rather than blocking `device_exec`.
