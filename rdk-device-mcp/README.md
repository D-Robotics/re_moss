# `@re-moss/rdk-device-mcp`

Standalone, zero-login MCP server exposing **10 hardened RDK device & hardware tools** for Codex (`re_moss`).

## Included Tools (10)

| Tool | Purpose |
| --- | --- |
| `device_list` | List configured devices, default target, auth reference, and live SSH status |
| `device_connect` | Connect / switch / remove devices, or LAN `/24` SSH port-22 scan |
| `device_exec` | Persistent SSH shell (preserves `cd`, `export`, sourced TROS/ROS2), ANSI stripping, 16K char cap with `~/.re_moss/tmp/` overflow, local hard-block for destructive system & `/userdata/<app>` commands |
| `device_process` | Manage long-running board background jobs (`start` / `list` / `logs` / `stop`) via `setsid` process groups so `ros2 launch` / inference servers never block SSH or leave orphan child processes |
| `device_file_read` | Read remote files or list directories; supports `start_line`/`end_line`/`tail_lines` pagination for >256KB logs, suppresses binary files, blocks credential reads |
| `device_file_write` | Write files (auto-creating parent dirs) or apply targeted `mode="patch"` replacements |
| `device_sync` | SHA256-aware incremental directory upload (skips symlinks safely, extracts with `--no-same-owner`), single-file upload, and single-file download |
| `device_probe` | Structured read-only diagnostics (`summary`, `info`, `resources` w/ `hrut_somstatus` & BPU, `temperature` w/ DDR vs CPU labels, `network`, `processes`, `cameras` w/ USB & RDK `cam-service`, `robotics_status` w/ `/opt/tros/humble`, overlays & `RMW_IMPLEMENTATION`) |
| `device_fleet_probe` | Bounded-concurrency read-only probe across multiple devices |
| `schematic_read` | Local workspace-sandboxed KiCad / SVG / PDF schematic parser (8MB cap, symlink escape protection) |

## Build & Live Verification

```bash
npm install
npm run build

# Run 16 end-to-end MCP stdio checks against a live RDK X5 / MagicBox:
RE_MOSS_DEVICE_PASSWORD=<board-password> npm run test:live -- 192.168.127.10
```

## Connect to Codex (`re_moss`)

See [codex-config.example.toml](./codex-config.example.toml) to mount both `rdk-device` (9 tools) and pinned `rdk-docs-mcp@0.3.0` (6 read-only tools) in `~/.codex/config.toml`.
