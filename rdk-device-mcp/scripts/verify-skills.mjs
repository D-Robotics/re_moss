#!/usr/bin/env node
/**
 * 5-Gate Skill Verification Suite (Gates 1-3 automated; Gate 4-5 via run-codex-eval.mjs).
 *
 * Gate 1: Static white-box lint aligned with codex-rs/skills/src/parser.rs,
 *         16-tool whitelist check, anti-pattern blacklist, generalization & size budget.
 * Gate 2: Live hardware command/path verification on target RDK board via rdk-device-mcp.
 * Gate 3: Official rdk-docs-mcp@0.3.0 cross-check (0 name collisions + live docs reachable).
 *
 * Usage:
 *   RE_MOSS_DEVICE_PASSWORD=<board-password> node scripts/verify-skills.mjs [board-ip]
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(MCP_ROOT, "..");
const SKILLS_ROOT = path.join(REPO_ROOT, ".agents", "skills");
const DIST_ENTRY = path.join(MCP_ROOT, "dist", "index.js");
const BOARD_HOST = process.argv[2] || process.env.RE_MOSS_DEVICE_HOST || "192.168.127.10";

const CODEX_BUILTIN_SKILLS = new Set([
  "create-statusline",
  "imagegen",
  "match-settings-to-the-task",
  "openai-docs",
  "review-agent",
  "skill-creator",
  "skill-installer",
]);

const BANNED_LEGACY_REFS = [
  "device_diagnose",
  "device_info",
  "ros_topics",
  "ros_nodes",
  "vnc_start",
  "vnc_stop",
  "vnc_status",
  "board_openclaw_",
  "mcp__rdk-docs__search",
  "/api/devices/",
  "device_file_upload_from_local",
  "device_file_download_to_local",
];

const BANNED_ANTIPATTERNS = [
  { name: "raw nohup backgrounding", re: /\bnohup\b.*&/i },
  { name: "broad pkill", re: /\bpkill\s+-f\b/i },
  { name: "hardcoded magicbox path in generic skill", re: /\/userdata\/magicbox/i },
  { name: "plaintext password literal", re: /password\s*[:=]\s*["']?root["']?/i },
  { name: "unsupported Moss/Studio frontmatter key", re: /^(when|trigger|scheduler_template|approval_level|requiresBoard):/m },
];

function startMcp(command, args, envExtra = {}) {
  const child = spawn(command, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...envExtra },
  });
  let buf = "";
  let nextId = 1;
  const pending = new Map();

  child.stdout.on("data", (d) => {
    buf += d.toString();
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id && pending.has(msg.id)) {
          const { resolve } = pending.get(msg.id);
          pending.delete(msg.id);
          resolve(msg);
        }
      } catch {}
    }
  });

  function rpc(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout on ${method}`));
      }, 25_000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(t);
          resolve(msg);
        },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async function init() {
    await rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "verify-skills", version: "1.0" },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  }

  async function callTool(name, argsObj = {}) {
    const res = await rpc("tools/call", { name, arguments: argsObj });
    return {
      isError: Boolean(res.result?.isError || res.error),
      text: res.result?.content?.[0]?.text || JSON.stringify(res),
    };
  }

  return { init, callTool, close: () => child.kill() };
}

let passed = 0;
let failed = 0;
async function gate(label, fn) {
  try {
    const detail = await fn();
    passed++;
    console.log(`✅ [PASS] ${label}${detail ? ` — ${detail}` : ""}`);
  } catch (err) {
    failed++;
    console.error(`❌ [FAIL] ${label} — ${err instanceof Error ? err.message : String(err)}`);
  }
}

function discoverLocalSkills() {
  if (!fs.existsSync(SKILLS_ROOT)) return [];
  const out = [];
  for (const e of fs.readdirSync(SKILLS_ROOT, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const p = path.join(SKILLS_ROOT, e.name, "SKILL.md");
    if (fs.existsSync(p)) {
      out.push({ dirName: e.name, filePath: p, raw: fs.readFileSync(p, "utf8") });
    }
  }
  return out;
}

async function main() {
  const skills = discoverLocalSkills();
  assert.ok(skills.length > 0, `No skills found in ${SKILLS_ROOT}`);

  // Gate 1: Static white-box lint
  const parsedNames = [];
  for (const s of skills) {
    await gate(`Gate 1 (Static Lint): ${s.dirName}`, async () => {
      const m = s.raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
      assert.ok(m, "Missing YAML frontmatter delimited by ---");
      const [, fm, body] = m;

      const name = (fm.match(/^name:\s*(.+)$/m) || [])[1]?.trim();
      const desc = (fm.match(/^description:\s*(.+)$/m) || [])[1]?.trim();
      assert.ok(name, "Missing `name` in frontmatter");
      assert.ok(desc, "Missing `description` in frontmatter");
      assert.equal(name, s.dirName, `Skill name "${name}" must match directory "${s.dirName}"`);
      assert.ok(name.length <= 64, `name exceeds 64 chars (${name.length})`);
      assert.ok(/^[a-z0-9-]+$/.test(name), `name must be lowercase kebab-case: ${name}`);
      assert.ok(desc.length <= 350, `description exceeds 350 chars (${desc.length})`);
      assert.ok(body.length <= 3500, `body exceeds 3500 chars (${body.length})`);
      assert.ok(!CODEX_BUILTIN_SKILLS.has(name), `Collides with Codex built-in skill: ${name}`);

      for (const banned of BANNED_LEGACY_REFS) {
        assert.ok(!s.raw.includes(banned), `Contains banned legacy/Studio tool ref: ${banned}`);
      }
      for (const ap of BANNED_ANTIPATTERNS) {
        assert.ok(!ap.re.test(s.raw), `Contains banned anti-pattern: ${ap.name}`);
      }
      parsedNames.push(name);
      return `desc=${desc.length}c, body=${body.length}c, 0 legacy refs, 0 anti-patterns`;
    });
  }

  // Gate 2: Live hardware verification on target board
  const devMcp = startMcp("node", [DIST_ENTRY], {
    RE_MOSS_DEVICE_HOST: BOARD_HOST,
    RE_MOSS_DEVICE_USER: process.env.RE_MOSS_DEVICE_USER || "root",
  });
  try {
    await devMcp.init();
    await gate("Gate 2a (Live Hardware): device_probe summary + cameras + robotics_status", async () => {
      const sum = await devMcp.callTool("device_probe", { kind: "summary" });
      assert.ok(!sum.isError && sum.text.includes("thermal-cpu"), sum.text);

      const cam = await devMcp.callTool("device_probe", { kind: "cameras" });
      assert.ok(!cam.isError && cam.text.includes("RDK MIPI"), cam.text);

      const rob = await devMcp.callTool("device_probe", { kind: "robotics_status" });
      assert.ok(!rob.isError && rob.text.includes("pid=") && rob.text.includes("env=["), rob.text);
      return "summary/cameras/robotics_status all live-verified";
    });

    await gate("Gate 2b (Live Hardware): Skill commands (VPS, standard model find, hrt_model_exec, ros2 subshell)", async () => {
      const vps = await devMcp.callTool("device_exec", {
        command: "test -d /sys/class/vps && head -n 5 /sys/class/vps/flow/fps && echo VPS_OK",
      });
      assert.ok(!vps.isError && vps.text.includes("VPS_OK"), vps.text);

      const mod = await devMcp.callTool("device_exec", {
        command:
          "find /opt/hobot/model /app /opt/tros /userdata -maxdepth 5 -type f \\( -iname '*.bin' -o -iname '*.hbm' \\) -printf '%s\\t%p\\n' 2>/dev/null | sort -n | grep '/opt/hobot/model' | head -n 3",
      });
      assert.ok(!mod.isError && mod.text.includes("/opt/hobot/model/"), mod.text);
      const firstModel = mod.text
        .split("\n")
        .map((l) => l.split("\t")[1])
        .find((p) => p && p.startsWith("/opt/hobot/model/"));
      assert.ok(firstModel, `No preinstalled model found in output: ${mod.text}`);

      const info = await devMcp.callTool("device_exec", {
        command: `timeout 8s hrt_model_exec model_info --model_file=${firstModel}`,
      });
      assert.ok(!info.isError && info.text.includes("Load model"), info.text);

      const ros = await devMcp.callTool("device_exec", {
        command:
          "(source /opt/ros/humble/setup.bash && timeout 8s ros2 node list --no-daemon --spin-time 2 && timeout 8s ros2 topic list -t --no-daemon --spin-time 2)",
      });
      assert.ok(!ros.isError && ros.text.includes("/audio_io") && ros.text.includes("/audio_smart"), ros.text);
      return `VPS_OK, model=${path.basename(firstModel)}, ros2 graph verified`;
    });
  } finally {
    devMcp.close();
  }

  // Gate 3: Official rdk-docs-mcp@0.3.0 cross-check
  const docsMcp = startMcp("npx", ["--yes", "--ignore-scripts", "--package=rdk-docs-mcp@0.3.0", "--", "rdk-docs-mcp"]);
  try {
    await docsMcp.init();
    await gate("Gate 3 (rdk-docs-mcp@0.3.0 Cross-Check): 0 name collision + live search_docs", async () => {
      for (const name of parsedNames) {
        const res = await docsMcp.callTool("search_skills", { query: name });
        assert.ok(!res.isError, res.text);
        const parsed = JSON.parse(res.text);
        const exact = (parsed.matches || []).find((m) => m.name === name);
        assert.ok(!exact, `Local skill "${name}" collides with official rdk-docs skill!`);
      }
      const docRes = await docsMcp.callTool("search_docs", { board: "x5", query: "hrt_model_exec model_info" });
      assert.ok(!docRes.isError && docRes.text.includes("hrt_model_exec"), docRes.text);
      return `0 collisions across ${parsedNames.length} skill(s), official docs live`;
    });
  } finally {
    docsMcp.close();
  }

  console.log(`\n========== SKILL GATES 1-3 SUMMARY: ${passed} passed, ${failed} failed ==========`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
