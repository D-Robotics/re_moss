# `re-moss` (Moss)

Standalone CLI agent for D-Robotics RDK boards (X3 / X5 / Ultra / S100 / S600) and Linux robotics devices.

- **Pure Moss interactive TUI** with real-time `/` slash command autocomplete, streaming Markdown highlighting, minimalist `● / ⎿` layout, and **mid-turn live input steering** (type & press Enter while Moss is running, or `Esc` to interrupt)
- **Zero-interruption Turbo permissions by default** + in-app `/permissions` switcher (`Turbo` / `Auto` / `Review`)
- **In-app `/model` & `/key`**: configure Base URL, masked API Key (`0600` secret store), pick models from live `/models`, and hot-switch without restarting
- **In-app `/device`**: scan local `/24` LAN or connect via IP + user + masked password — no manual `export` env vars required
- **16 zero-login verified MCP tools**: 10 hardened `rdk-device` tools + 6 pinned read-only `rdk-docs-mcp@0.3.0` tools
- **Transparent local `Responses ↔ Chat Completions` proxy** (auto-detected per model)
- **Board-agnostic operating protocol + 5-gate verified `rdk-board-diagnostics` skill**

## Install

Requires **Node.js >= 22**.

```bash
npm install -g https://github.com/D-Robotics/re_moss/releases/download/v0.4.0/re-moss-0.4.0.tgz
```

## Quick Start

```bash
re-moss
```

Inside Moss, type **`/`** to see all interactive commands:
- `/btw <question>` — Ask a quick side-question without interrupting the active task or polluting main context
- `/plan` — Toggle read-only planning mode (inspect & propose plans without editing files or mutating the board)
- `/compact` — Compact long conversation context via native engine compaction
- `/undo` — Revert the last turn cleanly
- `/resume` — List and resume previous Moss sessions
- `/diff` / `/copy` — Inspect workspace Git diff or copy the last answer to clipboard
- `/model` — Configure or switch LLM model, Base URL & API Key
- `/device` — Scan LAN or connect/switch RDK board (IP / username / masked password)
- `/permissions` — Switch permission mode: `Turbo` (default, fully automatic) / `Auto` / `Review`
- `/key` — Rotate API Key safely (masked input + live probe)
- `/skills` / `/doctor` / `/new` / `/help` / `/exit`
