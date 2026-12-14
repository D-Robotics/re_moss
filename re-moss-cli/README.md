# `re-moss`

Standalone CLI agent for D-Robotics RDK boards (X3 / X5 / Ultra / S100 / S600) and Linux robotics devices, powered by OpenAI Codex CLI.

Ships self-contained with:
- **Bundled Codex CLI** (`@openai/codex`) — zero separate CLI install
- **16 zero-login verified MCP tools**:
  - 10 hardened `rdk-device` tools (`device_list`, `device_connect`, `device_exec`, `device_process`, `device_file_read`, `device_file_write`, `device_sync`, `device_probe`, `device_fleet_probe`, `schematic_read`)
  - 6 pinned read-only `rdk-docs-mcp@0.3.0` tools (official docs + 28+ official RDK skills)
- **Interactive model & key wizard** (`re-moss model add` / `re-moss model key`) supporting OpenAI, Volcengine Ark, Alibaba DashScope, DeepSeek, OpenRouter, Ollama, LM Studio, or any custom gateway
- **Transparent local `Responses ↔ Chat Completions` proxy** (auto-detected per profile, supports Codex namespaced MCP tool calling & streaming SSE)
- **Global board-agnostic operating protocol + 5-gate verified `rdk-board-diagnostics` skill**

## Install

Requires **Node.js >= 22**.

Install directly from GitHub Releases (no repo clone required):

```bash
npm install -g https://github.com/D-Robotics/re_moss/releases/download/v0.1.0/re-moss-0.1.0.tgz
```

Or from npm (if published):

```bash
npm install -g re-moss
```

## Quick Start

```bash
# 1. Interactive model & API key setup (or just run `re-moss` on first launch)
re-moss model add

# 2. Export your RDK board credentials (never written to plaintext config)
export RE_MOSS_DEVICE_HOST=192.168.127.10
export RE_MOSS_DEVICE_USER=root
export RE_MOSS_DEVICE_PASSWORD=<your-board-password>

# 3. Start coding & debugging on your RDK board
re-moss
```

## Common Commands

```bash
re-moss doctor                  # Verify bundled Codex, RDK MCP, protocol, skill & active model
re-moss model add               # Interactive wizard (preset/URL/model/key/advanced params + live probe)
re-moss model key [name]        # Rotate API key (masked input + live probe before overwriting)
re-moss model list              # List model profiles (keys always masked)
re-moss model use <name>        # Switch default profile
re-moss model test [name]       # Run connectivity, protocol & tool-calling probe
re-moss -p <name>               # Launch with a specific model profile
re-moss --use-chatgpt-auth      # Launch using existing ~/.codex/auth.json ChatGPT login
re-moss exec "给板子做一次全面体检"  # Run a non-interactive task
```

## Security Model
- `~/.re_moss/models.json` stores **zero plaintext API keys** (only env var references or secret store keys).
- `~/.re_moss/secrets.env` is stored with `chmod 600` and injected into the child process environment at launch.
- When an upstream provider only supports `/v1/chat/completions`, `re-moss` starts an ephemeral loopback proxy strictly on `127.0.0.1` protected by a per-process random bearer token and shuts it down on exit.
