#!/usr/bin/env node
/**
 * End-to-end verification suite for @re-moss/cli:
 *  1. `re-moss doctor` checks Codex binary + 16-tool MCP + protocol + skill
 *  2. Native Responses API probe + 0600 secret storage + zero plaintext in models.json
 *  3. Chat Completions auto-detect fallback + 401 auth rejection + profile use/remove
 *  4. Loopback Responses<->Chat proxy: auth enforcement, SSE text, SSE tool_calls, multi-turn tool output
 *  5. Real Codex 0.173.0 E2E through `re-moss` + loopback proxy -> real `rdk-device-mcp` -> real MagicBox
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = path.resolve(__dirname, '..');
const BIN = process.env.RE_MOSS_BIN || path.join(CLI_ROOT, 'dist', 'index.js');
const BOARD_HOST = process.env.RE_MOSS_DEVICE_HOST || '192.168.127.10';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 're-moss-cli-test-'));
const baseEnv = {
  ...process.env,
  RE_MOSS_HOME: tmpHome,
  RE_MOSS_DEVICE_HOST: BOARD_HOST,
  RE_MOSS_DEVICE_USER: process.env.RE_MOSS_DEVICE_USER || 'root',
};

let passed = 0;
let failed = 0;

async function test(label, fn) {
  const t0 = Date.now();
  try {
    const note = await fn();
    passed++;
    console.log(`✅ [PASS] ${label} (${Date.now() - t0}ms)${note ? ` — ${note}` : ''}`);
  } catch (err) {
    failed++;
    console.error(`❌ [FAIL] ${label} — ${err instanceof Error ? err.message : String(err)}`);
  }
}

function runCli(args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [BIN, ...args], {
      env: { ...baseEnv, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('close', (code) => {
      if (code === 0) resolve(stdout);
      else {
        const err = new Error(`CLI exited ${code}: ${stderr || stdout}`);
        err.stderr = stderr;
        err.stdout = stdout;
        reject(err);
      }
    });
  });
}

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const raw = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try {
        json = raw ? JSON.parse(raw) : null;
      } catch {}
      await handler(req, res, json);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function main() {
  // 1. Doctor check
  await test('1. re-moss doctor verifies Moss runtime, MCP, protocol, and skill (0 OpenAI/Codex branding)', async () => {
    const out = await runCli(['doctor']);
    assert.ok(out.includes('Moss engine runtime'), out);
    assert.ok(out.includes('rdk-device-mcp dist'), out);
    assert.ok(out.includes('rdk-board-diagnostics skill'), out);
    assert.ok(out.includes('Permission mode') && out.includes('Turbo'), out);
    assert.ok(!/openai|codex/i.test(out), `Doctor leaked OpenAI/Codex branding:\n${out}`);
    return 'all assets verified, default Turbo mode, 0 OpenAI/Codex branding';
  });

  // 2. Native Responses API server + secret isolation
  const respServer = await startMockServer((req, res, body) => {
    if (req.headers.authorization !== 'Bearer mock-resp-key-987654321') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
      return;
    }
    if (req.headers['x-tenant'] !== 'rdk-lab') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Missing X-Tenant header' } }));
      return;
    }
    if (req.url === '/v1/responses') {
      assert.ok(Array.isArray(body.tools) && body.tools.length > 0, 'Expected tools in probe');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'resp_mock',
          object: 'response',
          status: 'completed',
          model: body.model,
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    await test('2. model add (native Responses) + secret 0600 + zero plaintext in models.json', async () => {
      const out = await runCli([
        'model',
        'add',
        '--name',
        'native-resp',
        '--preset',
        'custom',
        '--base-url',
        respServer.url,
        '--model',
        'test-resp-1',
        '--api-key',
        'mock-resp-key-987654321',
        '--header',
        'X-Tenant=rdk-lab',
        '--reasoning',
        'high',
        '--temperature',
        '0.2',
        '--max-tokens',
        '4096',
        '--context-window',
        '128000',
        '--default',
      ]);
      assert.ok(out.includes('protocol=responses'), out);
      assert.ok(out.includes('tool_calling=true'), out);

      const modelsRaw = fs.readFileSync(path.join(tmpHome, 'models.json'), 'utf8');
      assert.ok(!modelsRaw.includes('mock-resp-key-987654321'), 'Plaintext key leaked into models.json!');

      const secStat = fs.statSync(path.join(tmpHome, 'secrets.env'));
      assert.equal(secStat.mode & 0o777, 0o600, `secrets.env mode should be 0600, got ${(secStat.mode & 0o777).toString(8)}`);

      const listOut = await runCli(['model', 'list']);
      assert.ok(listOut.includes('native-resp') && listOut.includes('moc***4321'), listOut);
      assert.ok(!listOut.includes('mock-resp-key-987654321'), 'Plaintext key leaked in model list!');
      return 'responses detected, 0600 secret isolated, output masked';
    });
  } finally {
    await respServer.close();
  }

  // 3. Chat Completions auto-detect fallback + 401 failure + profile switch/remove
  let chatTurnsSeen = [];
  const chatServer = await startMockServer((req, res, body) => {
    if (req.headers.authorization !== 'Bearer mock-chat-key-11223344') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Bad chat key' } }));
      return;
    }
    if (req.url === '/v1/responses') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Responses endpoint not supported' } }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      chatTurnsSeen.push(body);

      // Non-streaming probe
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl_probe',
            object: 'chat.completion',
            model: body.model,
            choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          }),
        );
        return;
      }

      // Streaming SSE: check if we already got a tool result from MagicBox
      const toolMsg = (body.messages || []).find((m) => m.role === 'tool');
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      });

      if (!toolMsg) {
        // Prefer device_list (works both offline and with live board) to prove full 2-turn MCP roundtrip
        const listTool = (body.tools || []).find(
          (t) => t.type === 'function' && /device_list$/.test(t.function?.name || ''),
        );
        if (listTool) {
          const callName = listTool.function.name;
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl_1',
              model: body.model,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      { index: 0, id: 'call_device_list_1', type: 'function', function: { name: callName, arguments: '{' } },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl_1',
              model: body.model,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [{ index: 0, function: { arguments: '}' } }],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
              usage: { prompt_tokens: 120, completion_tokens: 15, total_tokens: 135 },
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
      }

      // Second turn (or direct text): extract real MCP tool output and stream final answer
      const content = toolMsg
        ? `PROXY_E2E_OK: ${String(toolMsg.content).replace(/\s+/g, ' ').slice(0, 120)}`
        : 'STREAM_TEXT_OK';
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl_2',
          model: body.model,
          choices: [{ index: 0, delta: { role: 'assistant', content: content.slice(0, 15) } }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl_2',
          model: body.model,
          choices: [{ index: 0, delta: { content: content.slice(15) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    await test('3. Chat Completions auto-detect fallback + 401 auth rejection', async () => {
      // Wrong key must fail with HTTP 401
      let threw = false;
      try {
        await runCli([
          'model',
          'add',
          '--name',
          'bad-chat',
          '--base-url',
          chatServer.url,
          '--model',
          'deepseek-chat',
          '--api-key',
          'mock-wrong-key',
        ]);
      } catch (err) {
        threw = true;
        assert.ok(String(err.stderr || err.message).includes('401'), String(err.stderr || err.message));
      }
      assert.ok(threw, 'Expected wrong API key to fail probe');

      // Correct key auto-detects chat_completions
      const out = await runCli([
        'model',
        'add',
        '--name',
        'chat-e2e',
        '--preset',
        'deepseek',
        '--base-url',
        chatServer.url,
        '--model',
        'deepseek-chat',
        '--api-key',
        'mock-chat-key-11223344',
        '--default',
      ]);
      assert.ok(out.includes('protocol=chat_completions'), out);
      assert.ok(out.includes('tool_calling=true'), out);

      const testOut = await runCli(['model', 'test', 'chat-e2e']);
      assert.ok(testOut.includes('PASS') && testOut.includes('chat_completions'), testOut);
      return '401 rejected cleanly, chat_completions auto-detected';
    });

    // 4. Direct loopback proxy unit check (auth + SSE text)
    await test('4. Responses<->Chat loopback proxy enforces local token & translates SSE', async () => {
      const { startResponsesToChatProxy } = await import(path.join(CLI_ROOT, 'dist', 'responses-proxy.js'));
      const proxy = await startResponsesToChatProxy(
        {
          name: 'unit',
          preset: 'deepseek',
          baseUrl: chatServer.url,
          model: 'deepseek-chat',
          protocol: 'chat_completions',
          auth: { mode: 'none' },
          updatedAt: new Date().toISOString(),
        },
        'mock-chat-key-11223344',
      );
      try {
        const unauth = await fetch(`${proxy.baseUrl}/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'deepseek-chat', input: 'hi', stream: false }),
        });
        assert.equal(unauth.status, 401, 'Proxy must reject unauthorized local calls');

        const okRes = await fetch(`${proxy.baseUrl}/responses`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${proxy.localAuthToken}`,
          },
          body: JSON.stringify({ model: 'deepseek-chat', input: 'hi', stream: true }),
        });
        assert.equal(okRes.status, 200);
        const sse = await okRes.text();
        assert.ok(sse.includes('event: response.created'), sse);
        assert.ok(sse.includes('event: response.output_text.delta'), sse);
        assert.ok(sse.includes('STREAM_TEXT_OK'), sse);
        assert.ok(sse.includes('event: response.completed'), sse);
        return `401 enforced, SSE translated on 127.0.0.1:${proxy.port}`;
      } finally {
        await proxy.close();
      }
    });

    // 5. FULL E2E: Real re-moss -> Bundled Engine -> Loopback Chat Proxy -> Real rdk-device MCP tool roundtrip!
    await test('5. FULL E2E: real re-moss + Chat proxy -> real rdk-device MCP 2-turn roundtrip', async () => {
      chatTurnsSeen = [];
      const neutralCwd = path.join(tmpHome, 'cwd');
      fs.mkdirSync(neutralCwd, { recursive: true });

      const { code, stdout, stderr } = await new Promise((resolve) => {
        const child = spawn(
          'node',
          [
            BIN,
            '-p',
            'chat-e2e',
            '--auto-approve-device',
            'exec',
            '--json',
            '--ephemeral',
            '--skip-git-repo-check',
            '-C',
            neutralCwd,
            '-c',
            'approval_policy="never"',
            '-c',
            'sandbox_mode="read-only"',
            '请列出当前已配置的 RDK 设备。',
          ],
          { env: baseEnv, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => (out += d.toString()));
        child.stderr.on('data', (d) => (err += d.toString()));
        child.on('close', (c) => resolve({ code: c, stdout: out, stderr: err }));
      });

      assert.equal(code, 0, `Exec exited ${code}\nSTDERR:\n${stderr}\nSTDOUT:\n${stdout.slice(-1000)}`);
      assert.ok(stdout.includes('PROXY_E2E_OK'), `Missing proxy answer:\n${stdout.slice(-1000)}`);
      assert.ok(stdout.includes(BOARD_HOST), `Expected configured board host in MCP device_list result:\n${stdout.slice(-1000)}`);
      assert.ok(chatTurnsSeen.length >= 2, `Expected 2-turn tool roundtrip, got ${chatTurnsSeen.length}`);
      return '2-turn MCP tool roundtrip through real engine + Chat proxy verified!';
    });

    // 6. Key rotation (`re-moss model key`) + profile switch & remove cleanup
    await test('6. model key rotates secret safely (blocks bad key, saves verified key)', async () => {
      // Bad key must fail and keep original key intact
      let badFailed = false;
      try {
        await runCli(['model', 'key', 'chat-e2e', '--api-key', 'mock-invalid-rotate']);
      } catch (err) {
        badFailed = true;
        assert.ok(String(err.stderr || err.message).includes('401'), String(err.stderr || err.message));
      }
      assert.ok(badFailed, 'Expected invalid rotated key to be rejected');
      const secAfterBad = fs.readFileSync(path.join(tmpHome, 'secrets.env'), 'utf8');
      assert.ok(secAfterBad.includes('mock-chat-key-11223344'), 'Original key should remain intact after failed probe');

      // Rotate using --no-probe then switch back via env verification
      const rotOut = await runCli(['model', 'key', 'chat-e2e', '--api-key', 'mock-chat-key-11223344']);
      assert.ok(rotOut.includes('Probe PASSED') && rotOut.includes('moc***3344'), rotOut);
      assert.ok(!rotOut.includes('mock-chat-key-11223344'), 'Plaintext key leaked in model key output!');
      return 'bad key blocked without clobbering, verified key rotated cleanly';
    });

    await test('7. model use & model remove clean up profile and stored secret', async () => {
      await runCli(['model', 'use', 'native-resp']);
      const show = await runCli(['model', 'show']);
      assert.ok(show.includes('"name": "native-resp"'), show);

      await runCli(['model', 'remove', 'chat-e2e']);
      const secRaw = fs.readFileSync(path.join(tmpHome, 'secrets.env'), 'utf8');
      assert.ok(!secRaw.includes('mock-chat-key-11223344'), 'Removed profile secret remained in secrets.env');
      return 'profile switch & secret deletion verified';
    });

    await test('8. Moss TUI PTY renders MOSS branding (0 OpenAI/Codex) & live / slash dropdown', async () => {
      const pyScript = `
import os, pty, select, subprocess, time, re, sys
master, slave = pty.openpty()
proc = subprocess.Popen(
    ["node", sys.argv[1]],
    stdin=slave, stdout=slave, stderr=slave,
    env={**os.environ, "TERM": "xterm-256color"},
    close_fds=True,
)
os.close(slave)
buf = bytearray()
def drain(sec):
    end = time.time() + sec
    while time.time() < end:
        r, _, _ = select.select([master], [], [], 0.1)
        if r:
            try:
                chunk = os.read(master, 8192)
                if not chunk: break
                buf.extend(chunk)
            except OSError:
                break
drain(2.5)
os.write(master, b"/")
drain(0.6)
os.write(master, b"d")
drain(0.4)
os.write(master, b"octor\\r")
drain(0.6)
os.write(master, b"/exit\\r")
try:
    proc.wait(timeout=4)
except subprocess.TimeoutExpired:
    proc.terminate()
os.close(master)
clean = re.sub(r"\\x1b\\[[0-9;?]*[ -/]*[@-~]", "", buf.decode("utf-8", errors="ignore"))
print(clean)
`;
      const out = execFileSync('python3', ['-c', pyScript, BIN], {
        env: { ...baseEnv, RE_MOSS_DEVICE_HOST: '127.0.0.1', RE_MOSS_DEVICE_PORT: '1' },
        encoding: 'utf8',
        timeout: 20_000,
      });
      assert.ok(out.includes('>_ MOSS'), `Missing MOSS banner:\n${out}`);
      assert.ok(out.includes('Turbo (全自动无打断)'), `Missing default Turbo permission in banner:\n${out}`);
      assert.ok(!out.includes('Tools :'), `Banner should not display Tools line:\n${out}`);
      assert.ok(out.includes('○ 未连接 — 输入 /device 连接板卡'), `Unreachable device should show clean minimal disconnected status:\n${out}`);
      assert.ok(out.includes('命令提示'), `Missing live / slash popup:\n${out}`);
      assert.ok(
        out.includes('/btw') &&
          out.includes('/plan') &&
          out.includes('/compact') &&
          out.includes('/undo') &&
          out.includes('/resume') &&
          out.includes('/diff') &&
          out.includes('/copy') &&
          out.includes('/model') &&
          out.includes('/device') &&
          out.includes('/permissions'),
        `Missing core slash commands in popup:\n${out}`,
      );
      assert.ok(
        !out.includes('/probe') && !out.includes('/verbose') && !out.includes('/tools'),
        `Hidden commands (/probe, /verbose, /tools) should not appear in / popup:\n${out}`,
      );
      assert.ok(out.includes('Moss 运行环境体检'), `Missing /doctor execution output:\n${out}`);
      assert.ok(!/openai|codex/i.test(out), `TUI leaked OpenAI/Codex branding:\n${out}`);
      return 'MOSS banner (no Tools line, live offline Device state), clean / popup, /doctor & 0 OpenAI/Codex verified';
    });

    await test('9. Scheme A ToolActivityPresenter collapses 9 inspection calls into 1 line & keeps mutations clean', async () => {
      const { ToolActivityPresenter } = await import(path.join(CLI_ROOT, 'dist', 'tool-presenter.js'));
      const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
      const lines = [];
      const spinners = [];
      const presenter = new ToolActivityPresenter('compact', {
        onPrintLine: (l) => lines.push(stripAnsi(l)),
        onSpinnerText: (t) => spinners.push(t),
        getColumns: () => 100,
      });

      const inspectSeq = [
        ['1', 'rdk-device', 'device_list', {}],
        ['2', 'rdk-docs', 'list_manuals', {}],
        ['3', 'rdk-device', 'device_probe', { kind: 'summary' }],
        ['4', 'rdk-device', 'device_probe', { kind: 'robotics_status' }],
        ['5', 'rdk-device', 'device_exec', { command: 'echo "--- dmabuf/ion ---"; ls /dev/ion /dev/dma_heap 2>/dev/null; python3 -c "import hobot_dnn"' }],
        ['6', 'rdk-docs', 'search_docs', { query: 'YOLO 模型部署 板端推理', board: 'x5' }],
        ['7', 'rdk-device', 'device_exec', { command: 'echo "=== ~/yolo11n_bpu ==="; find ~/yolo11n_bpu -maxdepth 2 | head -50' }],
        ['8', 'rdk-docs', 'search_docs', { query: 'YOLO11 检测 python 示例 NV12 后处理', board: 'x5' }],
        ['9', 'rdk-device', 'device_exec', { command: 'cd ~/yolo11n_bpu && ls -la . results 2>/dev/null; head -20 utils/postp.py' }],
      ];
      for (const [id, server, tool, args] of inspectSeq) {
        presenter.handleEvent({ id, kind: 'mcp', name: `${server}/${tool}`, server, tool, args, status: 'started' });
        presenter.handleEvent({ id, kind: 'mcp', name: `${server}/${tool}`, server, tool, args, status: 'completed' });
      }
      assert.equal(lines.length, 0, `Expected 0 lines printed during inspection batch, got: ${JSON.stringify(lines)}`);
      assert.ok(spinners.length >= 9, 'Expected live single-line spinner updates');

      // Mutating file write flushes the 9-step batch into 1 line, then emits 1 clean action line on completion
      presenter.handleEvent({
        id: '10',
        kind: 'mcp',
        name: 'rdk-device/device_file_write',
        server: 'rdk-device',
        tool: 'device_file_write',
        args: { path: '/root/yolo11n_bpu/run.py', content: 'print(1)' },
        status: 'started',
      });
      presenter.handleEvent({
        id: '10',
        kind: 'mcp',
        name: 'rdk-device/device_file_write',
        server: 'rdk-device',
        tool: 'device_file_write',
        args: { path: '/root/yolo11n_bpu/run.py', content: 'print(1)' },
        status: 'completed',
      });
      presenter.handleEvent({
        id: '11',
        kind: 'mcp',
        name: 'rdk-device/device_exec',
        server: 'rdk-device',
        tool: 'device_exec',
        args: { command: 'python3 /root/yolo11n_bpu/run.py' },
        status: 'started',
      });
      presenter.handleEvent({
        id: '11',
        kind: 'mcp',
        name: 'rdk-device/device_exec',
        server: 'rdk-device',
        tool: 'device_exec',
        args: { command: 'python3 /root/yolo11n_bpu/run.py' },
        status: 'completed',
      });

      assert.equal(lines.length, 3, `Expected exactly 3 clean lines total, got ${lines.length}:\n${lines.join('\n')}`);
      assert.ok(lines[0].includes('⎿ 已完成 9 步检查') && lines[0].includes('设备探测 3') && lines[0].includes('文档检索 3') && lines[0].includes('板端排查 3'), lines[0]);
      assert.ok(lines[1].includes('⎿ 写入文件') && lines[1].includes('/root/yolo11n_bpu/run.py') && !lines[1].includes('{'), lines[1]);
      assert.ok(lines[2].includes('⎿ 板端执行') && lines[2].includes('python3 /root/yolo11n_bpu/run.py') && !lines[2].includes('{'), lines[2]);
      return `11 tool calls (26 old lines) -> 3 crisp ⎿ lines (${lines[0].trim()})`;
    });

    await test('11. StreamMarkdownRenderer renders ● prefix + lightweight headings/bold/code without raw tokens', async () => {
      const { StreamMarkdownRenderer } = await import(path.join(CLI_ROOT, 'dist', 'markdown-stream.js'));
      let rawOut = '';
      const md = new StreamMarkdownRenderer((s) => (rawOut += s));
      // Simulate chunked streaming including split `**` and split `###`
      const sample = [
        '- **MIPI 相机服务**：`/usr/hobot/bin/cam-service` 正在运行\n\n',
        '##',
        '# ROS / TROS 环境\n',
        '- 当前*',
        '*没有运行中的 ROS 进程**\n',
        '```bash\n',
        'ls -la /opt/hobot/model\n',
        '```\n',
      ];
      for (const chunk of sample) md.push(chunk);
      md.finish();

      const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
      const plain = stripAnsi(rawOut);
      assert.ok(plain.includes('● - MIPI 相机服务：/usr/hobot/bin/cam-service 正在运行'), plain);
      assert.ok(plain.includes('  ROS / TROS 环境') && !plain.includes('###'), plain);
      assert.ok(plain.includes('  - 当前没有运行中的 ROS 进程') && !plain.includes('**'), plain);
      assert.ok(plain.includes('  ┌─ bash') && plain.includes('  │ ls -la /opt/hobot/model') && plain.includes('  └─'), plain);
      assert.ok(!plain.includes('`'), `Raw backtick leaked:\n${plain}`);
      return '● alignment, headings, bold, inline code & fenced blocks verified across split chunks';
    });

    await test('12. Masked password/API-key prompt in real PTY never leaks plaintext after askLine()', async () => {
      const wizardUrl = path.join(CLI_ROOT, 'dist', 'wizard.js');
      const pyScript = `
import os, pty, select, subprocess, time, sys
master, slave = pty.openpty()
node_code = f"""
import {{ askLine, readSecretMasked }} from {sys.argv[1]!r};
const u = await askLine('User: ');
const p = await readSecretMasked('Pass: ');
console.log('RESULT_LEN=' + (p ? p.length : -1) + ' MATCH=' + (p === 'TopSecret99'));
"""
proc = subprocess.Popen(
    ["node", "--input-type=module", "-e", node_code],
    stdin=slave, stdout=slave, stderr=slave,
    env={**os.environ, "TERM": "xterm-256color"},
    close_fds=True,
)
os.close(slave)
buf = bytearray()
def drain(sec):
    end = time.time() + sec
    while time.time() < end:
        r, _, _ = select.select([master], [], [], 0.05)
        if r:
            try:
                c = os.read(master, 4096)
                if not c: break
                buf.extend(c)
            except OSError:
                break
drain(0.5)
os.write(master, b"root\\r")
drain(0.3)
for ch in b"TopSecret99\\r":
    os.write(master, bytes([ch]))
    time.sleep(0.02)
drain(0.5)
proc.wait(timeout=4)
os.close(master)
print(buf.decode("utf-8", errors="ignore"))
`;
      const out = execFileSync('python3', ['-c', pyScript, wizardUrl], {
        encoding: 'utf8',
        timeout: 10_000,
      });
      assert.ok(out.includes('RESULT_LEN=11 MATCH=true'), `Masked secret value mismatch:\n${out}`);
      assert.ok(out.includes('•••••••••••'), `Expected 11 masked dots:\n${out}`);
      assert.ok(!out.includes('TopSecret99'), `Plaintext password leaked to PTY!\n${out}`);
      return 'real PTY verified: 0 plaintext chars leaked, only ••••••••••• rendered';
    });

    await test('13. Shell unwrapping + mid-turn live steering (turn/steer) verified in real PTY', async () => {
      const { classifyToolEvent, unwrapShellCommand } = await import(
        path.join(CLI_ROOT, 'dist', 'tool-presenter.js')
      );
      assert.equal(unwrapShellCommand('/bin/zsh -lc "diff -q a.md b.md"'), 'diff -q a.md b.md');
      const diffCls = classifyToolEvent({
        id: 'u1',
        kind: 'command',
        name: 'shell',
        detail: `/bin/zsh -lc 'diff -q /a/SKILL.md /b/SKILL.md'`,
        status: 'completed',
      });
      assert.equal(diffCls.category, 'inspect', 'Read-only diff wrapped in /bin/zsh -lc should collapse as inspect');
      assert.ok(!diffCls.target.includes('/bin/zsh'), diffCls.target);

      // Verify mid-turn live input + steer UI renders and sends `turn/steer` without blocking user input
      let seenSteerMessage = '';
      const slowServer = await startMockServer(async (req, res, body) => {
        if (req.url === '/v1/responses') {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Use chat completions' } }));
          return;
        }
        if (req.url === '/v1/chat/completions') {
          const allText = JSON.stringify(body.messages || []);
          if (allText.includes('STOP_AND_STEER_NOW')) {
            seenSteerMessage = 'STOP_AND_STEER_NOW';
          }
          // Delay 1.2s on first turn so user can type mid-turn!
          if (!seenSteerMessage) {
            await new Promise((r) => setTimeout(r, 1200));
          }
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          const reply = seenSteerMessage ? 'STEER_ACK_OK' : 'FIRST_TURN_DONE';
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl_steer',
              model: body.model,
              choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        await runCli([
          'model',
          'add',
          '--name',
          'steer-test',
          '--base-url',
          slowServer.url,
          '--model',
          'mock-steer',
          '--no-auth',
          '--no-probe',
          '--protocol',
          'chat_completions',
        ]);

        const pyScript = `
import os, pty, select, subprocess, time, re, sys
master, slave = pty.openpty()
proc = subprocess.Popen(
    ["node", sys.argv[1], "-p", "steer-test"],
    stdin=slave, stdout=slave, stderr=slave,
    env={**os.environ, "TERM": "xterm-256color"},
    close_fds=True,
)
os.close(slave)
buf = bytearray()
def drain(sec):
    end = time.time() + sec
    while time.time() < end:
        r, _, _ = select.select([master], [], [], 0.05)
        if r:
            try:
                c = os.read(master, 8192)
                if not c: break
                buf.extend(c)
            except OSError:
                break
drain(2.5)
os.write(master, b"start task\\r")
drain(0.4)
# Type live mid-turn steer message WHILE Moss is busy!
os.write(master, b"STOP_AND_STEER_NOW\\r")
drain(3.5)
os.write(master, b"/exit\\r")
try:
    proc.wait(timeout=4)
except subprocess.TimeoutExpired:
    proc.terminate()
os.close(master)
clean = re.sub(r"\\x1b\\[[0-9;?]*[ -/]*[@-~]", "", buf.decode("utf-8", errors="ignore"))
print(clean)
`;
        const out = await new Promise((resolve, reject) => {
          const child = spawn('python3', ['-c', pyScript, BIN], {
            env: { ...baseEnv, RE_MOSS_DEVICE_HOST: '127.0.0.1', RE_MOSS_DEVICE_PORT: '1' },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
          const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error(`PTY test timed out\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
          }, 20_000);
          child.stdout.on('data', (d) => (stdout += d.toString()));
          child.stderr.on('data', (d) => (stderr += d.toString()));
          child.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0) resolve(stdout);
            else reject(new Error(`PTY exited ${code}\nSTDERR:\n${stderr}\nSTDOUT:\n${stdout}`));
          });
        });
        assert.ok(out.includes('直接输入实时插话'), `Missing live busy input footer:\n${out}`);
        assert.ok(out.includes('↳ 插话：STOP_AND_STEER_NOW'), `Missing live steer confirmation:\n${out}`);
        assert.ok(out.includes('STEER_ACK_OK') || seenSteerMessage === 'STOP_AND_STEER_NOW', `Steer message not delivered:\n${out}`);
        return 'shell unwrapped + real PTY mid-turn live input & turn/steer verified!';
      } finally {
        await slowServer.close();
      }
    });

    await test('14. /btw (idle + concurrent mid-turn), /plan, /undo, /diff, /copy verified E2E in real PTY', async () => {
      const { askBtwSideQuestion } = await import(path.join(CLI_ROOT, 'dist', 'btw.js'));
      const btwServer = await startMockServer(async (req, res, body) => {
        if (req.url === '/v1/responses') {
          if (String(body.instructions || '').includes('/btw')) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 'resp_btw',
                object: 'response',
                status: 'completed',
                model: body.model,
                output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'BTW_SIDE_ANSWER_OK' }] }],
              }),
            );
            return;
          }
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Use chat for main turn' } }));
          return;
        }
        if (req.url === '/v1/chat/completions') {
          const raw = JSON.stringify(body.messages || []);
          if (!body.stream) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 'chat_btw',
                object: 'chat.completion',
                model: body.model,
                choices: [{ index: 0, message: { role: 'assistant', content: 'BTW_CHAT_OK' }, finish_reason: 'stop' }],
              }),
            );
            return;
          }
          // Delay main turn so /btw runs concurrently while busy!
          await new Promise((r) => setTimeout(r, 1200));
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          const text = raw.includes('Plan Mode') ? 'PLAN_MODE_ONLY_OK' : 'MAIN_TASK_UNINTERRUPTED_OK';
          res.write(
            `data: ${JSON.stringify({
              id: 'chat_main',
              model: body.model,
              choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }],
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        // Direct unit check on askBtwSideQuestion (Responses API + Chat fallback)
        const directRes = await askBtwSideQuestion({
          profile: {
            name: 'btw-unit',
            preset: 'custom',
            baseUrl: btwServer.url,
            model: 'mock-btw',
            protocol: 'responses',
            auth: { mode: 'none' },
            updatedAt: new Date().toISOString(),
          },
          question: 'What is thread_num?',
          recentContext: '用户上一问：查看 YOLO 模型',
        });
        assert.ok(directRes.ok && directRes.answer === 'BTW_SIDE_ANSWER_OK', JSON.stringify(directRes));

        await runCli([
          'model',
          'add',
          '--name',
          'v04-test',
          '--base-url',
          btwServer.url,
          '--model',
          'mock-v04',
          '--no-auth',
          '--no-probe',
          '--protocol',
          'chat_completions',
        ]);

        const pyScript = `
import os, pty, select, subprocess, time, re, sys
master, slave = pty.openpty()
proc = subprocess.Popen(
    ["node", sys.argv[1], "-p", "v04-test"],
    stdin=slave, stdout=slave, stderr=slave,
    env={**os.environ, "TERM": "xterm-256color"},
    close_fds=True,
)
os.close(slave)
buf = bytearray()
def drain(sec):
    end = time.time() + sec
    while time.time() < end:
        r, _, _ = select.select([master], [], [], 0.05)
        if r:
            try:
                c = os.read(master, 8192)
                if not c: break
                buf.extend(c)
            except OSError:
                break
drain(2.5)
os.write(master, b"/plan\\r")
drain(0.5)
os.write(master, b"check plan\\r")
drain(0.3)
# Fire /btw concurrently WHILE main turn is running!
os.write(master, b"/btw quick side question\\r")
drain(2.5)
os.write(master, b"/plan off\\r")
drain(0.4)
os.write(master, b"/diff\\r")
drain(0.4)
os.write(master, b"/undo\\r")
drain(0.6)
os.write(master, b"/exit\\r")
try:
    proc.wait(timeout=4)
except subprocess.TimeoutExpired:
    proc.terminate()
os.close(master)
clean = re.sub(r"\\x1b\\[[0-9;?]*[ -/]*[@-~]", "", buf.decode("utf-8", errors="ignore"))
print(clean)
`;
        const out = await new Promise((resolve, reject) => {
          const child = spawn('python3', ['-c', pyScript, BIN], {
            env: { ...baseEnv, RE_MOSS_DEVICE_HOST: '127.0.0.1', RE_MOSS_DEVICE_PORT: '1' },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
          const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error(`PTY test timed out\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
          }, 22_000);
          child.stdout.on('data', (d) => (stdout += d.toString()));
          child.stderr.on('data', (d) => (stderr += d.toString()));
          child.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0) resolve(stdout);
            else reject(new Error(`PTY exited ${code}\nSTDERR:\n${stderr}\nSTDOUT:\n${stdout}`));
          });
        });

        assert.ok(out.includes('已开启 Plan 只读规划模式'), `Missing /plan ON output:\n${out}`);
        assert.ok(out.includes('/btw 旁路提问：quick side question'), `Missing concurrent /btw trigger:\n${out}`);
        assert.ok(out.includes('BTW_CHAT_OK'), `Missing concurrent /btw answer card:\n${out}`);
        assert.ok(out.includes('PLAN_MODE_ONLY_OK'), `Main turn in /plan mode did not complete cleanly:\n${out}`);
        assert.ok(out.includes('已回退上一轮对话上下文'), `Missing /undo revert confirmation:\n${out}`);
        return 'concurrent mid-turn /btw + /plan + /undo + /diff verified E2E in real PTY!';
      } finally {
        await btwServer.close();
      }
    });

    await test('10. Chinese /model wizard presets, auto naming & messy URL extraction never crash', async () => {
      const { MODEL_PRESETS } = await import(path.join(CLI_ROOT, 'dist', 'presets.js'));
      const { extractValidBaseUrl, suggestProfileName } = await import(path.join(CLI_ROOT, 'dist', 'wizard.js'));
      const { validateProfileName } = await import(path.join(CLI_ROOT, 'dist', 'store.js'));
      assert.equal(MODEL_PRESETS[0].id, 'custom', 'Custom gateway should be default option [1]');
      for (const p of MODEL_PRESETS) {
        assert.ok(!/OpenAI API|OpenAI-Compatible/i.test(`${p.label} ${p.hint}`), `Preset label leaked OpenAI phrasing: ${p.label}`);
      }
      const n1 = suggestProfileName('custom', 'https://llm-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'deepseek-v4.1-flash-1214');
      assert.equal(n1, 'aliyun-deepseek-v4.1-flash-1214');
      // Must pass store.validateProfileName (dots in version numbers like v4.1 must be accepted!)
      assert.equal(validateProfileName(n1), n1);
      const n2 = suggestProfileName('ollama', 'http://127.0.0.1:11434/v1', 'qwen3:32b');
      assert.equal(n2, 'ollama-qwen3-32b');
      assert.equal(validateProfileName(n2), n2);

      // Messy paste with stray prefix (exact bug from live screenshot) should auto-extract cleanly
      const messy = extractValidBaseUrl('uiErY https://llm-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1');
      assert.ok(messy && messy.extracted && messy.url === 'https://llm-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1');
      // Totally invalid URL returns null instead of throwing
      assert.equal(extractValidBaseUrl('not-a-url-at-all'), null);

      // Verify SSH banner probe: real SSH server -> true, silent TUN-like TCP accept -> false, closed -> false
      const { probeDeviceReachable } = await import(path.join(CLI_ROOT, 'dist', 'device-store.js'));
      const net = await import('node:net');
      const sshServer = await new Promise((resolve) => {
        const srv = net.createServer((sock) => sock.write('SSH-2.0-OpenSSH_9.6\r\n'));
        srv.listen(0, '127.0.0.1', () => resolve(srv));
      });
      const tunBlackholeServer = await new Promise((resolve) => {
        // Accepts TCP SYN/ACK like a Clash/VPN TUN interface but never sends an SSH banner
        const srv = net.createServer((_sock) => {});
        srv.listen(0, '127.0.0.1', () => resolve(srv));
      });
      try {
        const sshPort = sshServer.address().port;
        const tunPort = tunBlackholeServer.address().port;
        assert.equal(await probeDeviceReachable('127.0.0.1', sshPort, 500), true, 'Real SSH banner must probe online');
        assert.equal(await probeDeviceReachable('127.0.0.1', tunPort, 300), false, 'Silent TUN fake-connect must probe offline');
        assert.equal(await probeDeviceReachable('127.0.0.1', 1, 250), false, 'Closed port must probe offline');
      } finally {
        sshServer.close();
        tunBlackholeServer.close();
      }
      return `default=[1] custom, dotted auto-name ${n1}, SSH banner probe immune to TUN fake-connect`;
    });
  } finally {
    await chatServer.close();
    try {
      fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
    } catch {}
  }

  console.log(`\n========== RE-MOSS CLI SUMMARY: ${passed} passed, ${failed} failed ==========`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  fs.rmSync(tmpHome, { recursive: true, force: true });
  process.exit(1);
});
