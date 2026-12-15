# `re-moss` (Moss)

Standalone CLI agent for D-Robotics RDK boards (X3 / X5 / Ultra / S100 / S600) and Linux robotics devices.

- **Pure Moss interactive TUI** with real-time `/` slash command autocomplete (`↑/↓` select · `Tab` complete · `Enter` run) and minimalist collapsible tool output (`/verbose` to expand)
- **Zero-interruption Turbo permissions by default** + in-app `/permissions` switcher (`Turbo` / `Auto` / `Review`)
- **In-app `/model` & `/key`**: configure Base URL, masked API Key (`0600` secret store), pick models from live `/models`, and hot-switch without restarting
- **In-app `/device`**: scan local `/24` LAN or connect via IP + user + masked password — no manual `export` env vars required
- **16 zero-login verified MCP tools**: 10 hardened `rdk-device` tools + 6 pinned read-only `rdk-docs-mcp@0.3.0` tools
- **Transparent local `Responses ↔ Chat Completions` proxy** (auto-detected per model)
- **Board-agnostic operating protocol + 5-gate verified `rdk-board-diagnostics` skill**

## Install

Requires **Node.js >= 22**.

```bash
npm install -g https://github.com/D-Robotics/re_moss/releases/download/v0.2.5/re-moss-0.2.5.tgz
```

## Quick Start

```bash
re-moss
```

Inside Moss, type **`/`** to see all interactive commands:
- `/model` — Configure or switch LLM model, Base URL & API Key
- `/device` — Scan LAN or connect/switch RDK board (IP / username / masked password)
- `/permissions` — Switch permission mode: `Turbo` (default, fully automatic) / `Auto` / `Review`
- `/key` — Rotate API Key safely (masked input + live probe)
- `/probe` — Instant read-only board hardware/thermal/camera/ROS health check
- `/verbose` — Toggle minimalist collapsed tool summary (default) vs expanded single-line log
- `/tools` / `/skills` / `/doctor` / `/new` / `/help` / `/exit`
