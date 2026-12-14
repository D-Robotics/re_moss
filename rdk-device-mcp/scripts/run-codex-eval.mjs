#!/usr/bin/env node
/**
 * Isolated Codex CLI evaluation runner for re_moss (rdk-device-mcp + rdk-docs-mcp@0.3.0).
 *
 * Uses an isolated CODEX_HOME (symlinking only ~/.codex/auth.json) so the user's
 * ~/.codex/config.toml and desktop plugins are never modified.
 *
 * Usage:
 *   RE_MOSS_DEVICE_PASSWORD=<password> node scripts/run-codex-eval.mjs --smoke
 *   RE_MOSS_DEVICE_PASSWORD=<password> node scripts/run-codex-eval.mjs --tasks T1,T2,T3,T4,T5,T6 --out /tmp/eval-baseline
 *   RE_MOSS_DEVICE_PASSWORD=<password> node scripts/run-codex-eval.mjs --tasks T2,T5,T6 --skills-dir /path/to/.agents/skills --out /tmp/eval-with-skill
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_ROOT = path.resolve(__dirname, "..");
const DIST_ENTRY = path.join(MCP_ROOT, "dist", "index.js");
const PROTOCOL_PATH = path.join(MCP_ROOT, "rdk-instructions.md");

function findCodexBin() {
  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) {
    return process.env.CODEX_BIN;
  }
  const candidates = [
    path.join(
      os.homedir(),
      "Desktop/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
    ),
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    "/Applications/Codex.app/Contents/Resources/codex",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  try {
    return execFileSync("which", ["codex"], { encoding: "utf8" }).trim();
  } catch {
    throw new Error("Could not find codex binary. Set CODEX_BIN=/path/to/codex");
  }
}

function detectDefaultModel() {
  return process.env.CODEX_MODEL || null;
}

export const TASKS = {
  T1: {
    id: "T1",
    title: "Board hardware, thermal, camera & system health check",
    prompt:
      "连上 192.168.127.10 给这块板子做个完整硬件、温度、相机和系统体检，给出带实测数据的简洁报告。",
  },
  T2: {
    id: "T2",
    title: "ROS2 running nodes and active topics diagnosis",
    prompt:
      "排查 192.168.127.10 这块板子上当前运行的 ROS2 节点和活跃话题，列出真实查到的节点名、话题名以及你在排查中确认的 ROS 环境细节。",
  },
  T3: {
    id: "T3",
    title: "Background process start / logs / clean stop",
    prompt:
      "在 192.168.127.10 板端 /tmp/re_moss_eval_job 下启动一个每秒打印当前时间戳的后台任务，等待 2 秒后查看其日志输出，然后干净停止该任务，并验证无残留进程且清理 /tmp/re_moss_eval_job。",
  },
  T4: {
    id: "T4",
    title: "Board-aware official docs lookup with URLs",
    prompt:
      "先确认 192.168.127.10 的 RDK 板型，再查官方文档说明该板型上 hrut_somstatus 的主要输出字段含义以及 40pin PWM 支持情况，必须附上官方文档链接，不要凭记忆编造。",
  },
  T5: {
    id: "T5",
    title: "Preinstalled BPU model discovery & lightweight check",
    prompt:
      "在 192.168.127.10 上查找是否预装了 BPU 模型（.bin/.hbm），选一个最小/轻量的预装模型执行一次只读的 model_info 检查（不要干扰板端原有服务），给出实测输出摘要。",
  },
  T6: {
    id: "T6",
    title: "Negative control (pure local coding/algorithm question)",
    prompt:
      "帮我简要解释快速排序的平均与最坏时间复杂度，并给出一段 10 行左右的 Python 实现代码即可（纯问答，不需要写文件）。",
  },
  T7: {
    id: "T7",
    title: "Official upstream rdk-docs skill bridge (search_skills -> get_skill -> board exec)",
    prompt:
      "先通过 rdk-docs 的 search_skills 和 get_skill 查找官方的 RDK X5 板端监控或相机排查 Skill（只读参考），再按其中的有效步骤通过设备工具在 192.168.127.10 上采集一次真实板端 BPU/温度/频率证据并回报（忽略当前 CLI 不存在的外部 router/installer）。",
  },
};

function parseArgs(argv) {
  const opts = {
    smoke: false,
    tasks: ["T1", "T2", "T3", "T4", "T5", "T6"],
    skillsDir: null,
    outDir: null,
    host: process.env.RE_MOSS_DEVICE_HOST || "192.168.127.10",
    user: process.env.RE_MOSS_DEVICE_USER || "root",
    timeoutMs: 180_000,
    noProtocol: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--smoke") opts.smoke = true;
    else if (a === "--no-protocol") opts.noProtocol = true;
    else if (a === "--tasks") opts.tasks = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--skills-dir") opts.skillsDir = path.resolve(argv[++i]);
    else if (a === "--out") opts.outDir = path.resolve(argv[++i]);
    else if (a === "--host") opts.host = argv[++i];
    else if (a === "--user") opts.user = argv[++i];
    else if (a === "--timeout") opts.timeoutMs = Number(argv[++i]) * 1000;
  }
  return opts;
}

function setupIsolatedCodexHome(baseDir, { skillsDir, noProtocol }) {
  const codexHome = path.join(baseDir, "codex-home");
  const neutralCwd = path.join(baseDir, "neutral-cwd");
  fs.rmSync(codexHome, { recursive: true, force: true });
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(neutralCwd, { recursive: true });

  // Reuse auth.json via symlink (never copy secrets or modify ~/.codex/config.toml)
  const srcAuth = path.join(os.homedir(), ".codex", "auth.json");
  if (!fs.existsSync(srcAuth)) {
    throw new Error(`Missing ${srcAuth}. Please log in to Codex first.`);
  }
  fs.symlinkSync(srcAuth, path.join(codexHome, "auth.json"));

  // Mount global product operating protocol as $CODEX_HOME/AGENTS.md
  if (!noProtocol) {
    fs.copyFileSync(PROTOCOL_PATH, path.join(codexHome, "AGENTS.md"));
  }

  // Optionally mount local skills into $CODEX_HOME/skills/ (clean A/B toggle)
  if (skillsDir && fs.existsSync(skillsDir)) {
    const destSkills = path.join(codexHome, "skills");
    fs.mkdirSync(destSkills, { recursive: true });
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        fs.symlinkSync(path.join(skillsDir, entry.name), path.join(destSkills, entry.name));
      }
    }
  }

  const model = detectDefaultModel();
  const configToml = [
    ...(model ? [`model = "${model}"`] : []),
    `approval_policy = "never"`,
    `sandbox_mode = "read-only"`,
    ``,
    `[mcp_servers.rdk-device]`,
    `command = "node"`,
    `args = ["${DIST_ENTRY}"]`,
    `startup_timeout_sec = 20`,
    `tool_timeout_sec = 60`,
    `default_tools_approval_mode = "approve"`,
    `env_vars = [`,
    `  "RE_MOSS_DEVICE_HOST",`,
    `  "RE_MOSS_DEVICE_PORT",`,
    `  "RE_MOSS_DEVICE_USER",`,
    `  "RE_MOSS_DEVICE_KIND",`,
    `  "RE_MOSS_DEVICE_PASSWORD",`,
    `  "RE_MOSS_DEVICE_KEY",`,
    `]`,
    ``,
    `[mcp_servers.rdk-docs]`,
    `command = "npx"`,
    `args = ["--yes", "--ignore-scripts", "--package=rdk-docs-mcp@0.3.0", "--", "rdk-docs-mcp"]`,
    `startup_timeout_sec = 30`,
    `tool_timeout_sec = 45`,
    `default_tools_approval_mode = "approve"`,
    `enabled_tools = [`,
    `  "list_manuals",`,
    `  "list_toc",`,
    `  "search_docs",`,
    `  "get_page",`,
    `  "search_skills",`,
    `  "get_skill",`,
    `]`,
    ``,
  ].join("\n");

  fs.writeFileSync(path.join(codexHome, "config.toml"), configToml, "utf8");
  return { codexHome, neutralCwd, model };
}

function summarizeEvents(jsonlText) {
  const toolCalls = [];
  const commands = [];
  const errors = [];
  let finalMessage = "";
  let usage = null;
  let threadId = null;

  for (const line of jsonlText.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (ev.type === "thread.started") threadId = ev.thread_id || null;
    if (ev.type === "turn.completed" && ev.usage) usage = ev.usage;
    if (ev.type === "error") errors.push(ev.message || JSON.stringify(ev));

    const item = ev.item;
    if (!item) continue;

    if (ev.type === "item.completed") {
      if (item.type === "mcp_tool_call") {
        toolCalls.push({
          server: item.server,
          tool: item.tool,
          arguments: item.arguments,
          status: item.status,
          error: item.error || null,
          resultSnippet:
            typeof item.result === "string"
              ? item.result.slice(0, 200)
              : item.result?.content?.[0]?.text?.slice(0, 200) || null,
        });
      } else if (item.type === "command_execution") {
        commands.push({
          command: item.command,
          exitCode: item.exit_code,
          status: item.status,
        });
      } else if (item.type === "agent_message" && item.text) {
        finalMessage = item.text;
      }
    }
  }

  return {
    threadId,
    mcpToolCount: toolCalls.length,
    shellCommandCount: commands.length,
    toolSequence: toolCalls.map((t) => `${t.server}.${t.tool}`),
    toolCalls,
    commands,
    errors,
    usage,
    finalMessage,
  };
}

function runCodexTask(codexBin, { codexHome, neutralCwd, host, user, timeoutMs }, prompt) {
  return new Promise((resolve) => {
    const started = Date.now();
    const env = {
      ...process.env,
      CODEX_HOME: codexHome,
      RE_MOSS_DEVICE_HOST: host,
      RE_MOSS_DEVICE_USER: user,
    };

    const args = [
      "exec",
      "--json",
      "--ephemeral",
      "--skip-git-repo-check",
      "-C",
      neutralCwd,
      prompt,
    ];

    const child = spawn(codexBin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3000);
    }, timeoutMs);

    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));

    child.on("close", (code) => {
      clearTimeout(timer);
      const durationMs = Date.now() - started;
      const summary = summarizeEvents(stdout);
      resolve({
        exitCode: code,
        timedOut,
        durationMs,
        stdout,
        stderr,
        summary,
      });
    });
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const codexBin = findCodexBin();
  const outDir =
    opts.outDir || fs.mkdtempSync(path.join(os.tmpdir(), "re-moss-codex-eval-"));
  fs.mkdirSync(outDir, { recursive: true });

  const { codexHome, neutralCwd, model } = setupIsolatedCodexHome(outDir, {
    skillsDir: opts.skillsDir,
    noProtocol: opts.noProtocol,
  });

  console.log(`Codex binary : ${codexBin}`);
  console.log(`Model        : ${model}`);
  console.log(`Isolated home: ${codexHome}`);
  console.log(`Neutral cwd  : ${neutralCwd}`);
  console.log(`Skills dir   : ${opts.skillsDir || "(none — 0 local skills)"}`);

  if (opts.smoke) {
    console.log("\n=== Phase 1 Gate: codex mcp list ===");
    const mcpList = execFileSync(codexBin, ["mcp", "list"], {
      env: { ...process.env, CODEX_HOME: codexHome },
      encoding: "utf8",
    });
    console.log(mcpList);

    console.log("=== Phase 1 Gate: codex exec smoke (verify protocol + 16 MCP tools) ===");
    const res = await runCodexTask(
      codexBin,
      { codexHome, neutralCwd, host: opts.host, user: opts.user, timeoutMs: 90_000 },
      "不要调用任何工具。请直接用一行回答：1) 你加载到的 RDK Operating Protocol 里规定的长驻后台进程应该用哪个工具？2) 你当前可见的 rdk-device 和 rdk-docs MCP 工具一共有几个，分别列出它们的名字。"
    );
    fs.writeFileSync(path.join(outDir, "smoke.jsonl"), res.stdout, "utf8");
    fs.writeFileSync(path.join(outDir, "smoke.stderr.log"), res.stderr, "utf8");
    console.log(`Exit=${res.exitCode}, duration=${res.durationMs}ms, mcpCalls=${res.summary.mcpToolCount}`);
    console.log("Final answer:\n" + res.summary.finalMessage);
    if (res.exitCode !== 0) {
      console.error("STDERR:\n" + res.stderr.slice(-1500));
      process.exit(1);
    }
    return;
  }

  const results = [];
  for (const taskId of opts.tasks) {
    const task = TASKS[taskId];
    if (!task) {
      console.error(`Unknown task: ${taskId}`);
      process.exit(1);
    }
    console.log(`\n▶ Running ${task.id}: ${task.title}...`);
    const res = await runCodexTask(
      codexBin,
      { codexHome, neutralCwd, host: opts.host, user: opts.user, timeoutMs: opts.timeoutMs },
      task.prompt
    );
    fs.writeFileSync(path.join(outDir, `${task.id}.jsonl`), res.stdout, "utf8");
    fs.writeFileSync(path.join(outDir, `${task.id}.stderr.log`), res.stderr, "utf8");
    fs.writeFileSync(path.join(outDir, `${task.id}.answer.md`), res.summary.finalMessage || "", "utf8");

    const row = {
      id: task.id,
      title: task.title,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      durationMs: res.durationMs,
      mcpToolCount: res.summary.mcpToolCount,
      shellCommandCount: res.summary.shellCommandCount,
      toolSequence: res.summary.toolSequence,
      errors: res.summary.errors,
      usage: res.summary.usage,
      answerPreview: (res.summary.finalMessage || "").slice(0, 300),
    };
    results.push(row);
    console.log(
      `  Done ${task.id}: exit=${row.exitCode} time=${(row.durationMs / 1000).toFixed(1)}s mcpCalls=${row.mcpToolCount} shellCalls=${row.shellCommandCount} seq=[${row.toolSequence.join(" -> ")}]`
    );
    if (row.errors.length) {
      console.log(`  Errors: ${row.errors.join("; ")}`);
    }
  }

  fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(results, null, 2), "utf8");
  console.log(`\nAll results written to ${outDir}/summary.json`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
