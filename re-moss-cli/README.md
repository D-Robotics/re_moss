# `@re-moss/cli` (`re-moss`)

Zero-runtime-dependency CLI launcher for `re_moss`: wraps Codex CLI with interactive user model configuration, multi-profile switching, isolated `0600` secret storage, live connectivity + tool-calling probing, transparent local `Responses ↔ Chat Completions` proxying, and auto-wired RDK MCP servers (`rdk-device` + `rdk-docs@0.3.0`), global operating protocol, and verified skills.

## Quick Start

```bash
cd re-moss-cli
npm install
npm run build
npm link   # installs global `re-moss` command
```

### 1. Configure a model interactively (preset + custom URL/model/key/advanced params)
```bash
re-moss model add
```
Rotate an existing profile's API key in 3 seconds (masked prompt + live probe before overwriting):
```bash
re-moss model key [profile-name]
```
Or non-interactively:
```bash
node dist/index.js model add \
  --name deepseek \
  --preset deepseek \
  --model deepseek-chat \
  --api-key-env DEEPSEEK_API_KEY \
  --reasoning medium \
  --temperature 0.2 \
  --default
```

### 2. Manage & test profiles
```bash
node dist/index.js model list
node dist/index.js model show
node dist/index.js model test
node dist/index.js model use <name>
node dist/index.js doctor
```

### 3. Launch Codex with your model + RDK board
```bash
export RE_MOSS_DEVICE_HOST=192.168.127.10
export RE_MOSS_DEVICE_USER=root
export RE_MOSS_DEVICE_PASSWORD=<board-password>

# Interactive session with default model profile
node dist/index.js

# Switch profile or override model on the fly
node dist/index.js -p deepseek
node dist/index.js --use-chatgpt-auth

# Non-interactive task
node dist/index.js exec "连上板子做一次全面体检"
```

## Security Model
- `~/.re_moss/models.json` stores **zero plaintext API keys** (only env var references or secret store keys).
- `~/.re_moss/secrets.env` is written with mode `0600` and injected into the child process environment at launch.
- When a provider only supports `/v1/chat/completions`, `re-moss` launches an ephemeral loopback proxy bound strictly to `127.0.0.1` protected by a per-process random bearer token and shuts it down automatically on exit.
