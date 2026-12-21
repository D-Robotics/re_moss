import type { ToolEvent } from './engine-client.js';

export type ToolDisplayMode = 'compact' | 'verbose';

export interface ToolSummary {
  category: 'inspect' | 'action';
  bucket: string;
  label: string;
  target: string;
}

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
};

const PROBE_KIND_LABELS: Record<string, string> = {
  summary: '硬件概览',
  hardware: '硬件信息',
  thermal: '温度与 BPU',
  robotics_status: 'ROS 与相机状态',
  camera: '相机链路',
  ros: 'ROS 状态',
  logs: '系统日志',
  network: '网络状态',
  processes: '运行进程',
  storage: '存储空间',
};

function charWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff)
  ) {
    return 2;
  }
  return 1;
}

export function truncateVisual(text: string, maxCols: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (maxCols <= 4) return clean.slice(0, maxCols);
  let width = 0;
  let out = '';
  for (const ch of clean) {
    const w = charWidth(ch);
    if (width + w > maxCols - 1) {
      return out.trimEnd() + '…';
    }
    out += ch;
    width += w;
  }
  return out;
}

export function formatDuration(ms: number): string {
  if (ms < 100) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m${s}s`;
}

function shortPath(p: string): string {
  const clean = p.trim();
  if (!clean) return '';
  if (clean.length <= 44) return clean;
  const parts = clean.split('/').filter(Boolean);
  if (parts.length <= 2) return clean;
  return `…/${parts.slice(-2).join('/')}`;
}

export function unwrapShellCommand(raw: string): string {
  const trimmed = raw.trim();
  const m = trimmed.match(/^\/(?:usr\/)?bin\/(?:zsh|bash|sh)\s+-[a-z]*c\s+([\s\S]+)$/);
  if (!m) return trimmed;
  let inner = m[1].trim();
  if (
    (inner.startsWith('"') && inner.endsWith('"')) ||
    (inner.startsWith("'") && inner.endsWith("'"))
  ) {
    inner = inner.slice(1, -1);
  }
  return inner.trim();
}

function isReadOnlyShellCommand(raw: string): boolean {
  const cmd = unwrapShellCommand(raw);
  if (!cmd) return true;

  // Strip safe stderr/stdout-to-null redirects before checking for output redirection
  const withoutSafeRedirects = cmd
    .replace(/\b[12]?\s*>\s*\/dev\/null\b/g, '')
    .replace(/\b2\s*>&\s*1\b/g, '');

  if (/[<>]/.test(withoutSafeRedirects)) return false;

  // Read-only Python import/version probes like `python3 -c "import hobot_dnn; print(...)"`
  const sanitized = withoutSafeRedirects.replace(
    /\bpython3?\s+-c\s+(?:"[^"]*"|'[^']*')/gi,
    (m) => (/open\s*\([^)]*['"][wa]|write\(|unlink|remove|rmtree|system\(|Popen|run\(/i.test(m) ? m : 'echo py_probe'),
  );

  // Explicit mutating / runtime execution indicators
  const mutatingRe =
    /(?:^|[;&|]\s*)(?:sudo\s+)?(?:mkdir|rm|mv|cp|chmod|chown|touch|tee|ln|dd|tar|unzip|zip|apt|apt-get|dpkg|pip|pip3|npm|npx|yarn|pnpm|python|python3|node|bash|sh|zsh|make|cmake|gcc|g\+\+|cargo|go|docker|systemctl|service|kill|pkill|killall|reboot|shutdown|wget|curl|scp|rsync|hrt_model_exec|hb_mapper|ros2\s+(?:run|launch|bag\s+record)|git\s+(?:commit|push|pull|checkout|reset|clean|add|merge|rebase)|sed\s+-i|perl\s+-i)\b/i;
  if (mutatingRe.test(sanitized)) return false;

  // Recognize common read-only inspection commands
  const readOnlyRe =
    /(?:^|[;&|]\s*)(?:cd|ls|ll|cat|head|tail|find|grep|egrep|fgrep|rg|diff|cmp|awk|sed|cut|sort|uniq|wc|tr|echo|printf|pwd|whoami|id|uname|hostname|uptime|df|du|free|top|ps|pgrep|which|whereis|type|stat|file|readlink|realpath|lsmod|lsusb|lspci|lscpu|lsblk|ip|ifconfig|ss|netstat|env|printenv|date|dmesg|journalctl|i2cdetect|v4l2-ctl|hrut_somstatus|ros2\s+(?:topic|node|param|service|interface|pkg)\s+(?:list|info|echo|show)|git\s+(?:status|log|diff|branch|show|rev-parse))\b/;
  return readOnlyRe.test(sanitized);
}

function summarizeCommand(raw: string): string {
  const clean = unwrapShellCommand(raw)
    .replace(/\s*2>\s*\/dev\/null/g, '')
    .replace(/\s*2>&1/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  // If the command starts with diagnostic `echo "--- ... ---"; real_cmd`, skip the banner echo
  const segments = clean
    .split(/&&|;/)
    .map((s) => s.trim())
    .filter(Boolean);
  const meaningful = segments.find((s) => !/^echo\s+["']?[=\-*#]+/.test(s)) || segments[0] || clean;
  return meaningful;
}

export function classifyToolEvent(ev: ToolEvent): ToolSummary {
  const args = ev.args ?? {};
  const str = (k: string): string => (typeof args[k] === 'string' ? (args[k] as string).trim() : '');

  if (ev.kind === 'mcp') {
    const server = ev.server || ev.name.split('/')[0] || '';
    const tool = ev.tool || ev.name.split('/')[1] || ev.name;

    if (server === 'rdk-docs' || ['list_manuals', 'list_toc', 'search_docs', 'get_page', 'search_skills', 'get_skill'].includes(tool)) {
      if (tool === 'list_manuals') {
        return { category: 'inspect', bucket: '文档检索', label: '查阅文档目录', target: '' };
      }
      if (tool === 'list_toc') {
        return { category: 'inspect', bucket: '文档检索', label: '查阅章节目录', target: str('manual') };
      }
      if (tool === 'search_docs') {
        return {
          category: 'inspect',
          bucket: '文档检索',
          label: '检索文档',
          target: str('query') ? `「${str('query')}」` : str('manual'),
        };
      }
      if (tool === 'get_page') {
        return {
          category: 'inspect',
          bucket: '文档检索',
          label: '阅读文档',
          target: str('path') || str('page') || str('manual'),
        };
      }
      if (tool === 'search_skills') {
        return {
          category: 'inspect',
          bucket: '文档检索',
          label: '检索官方 Skill',
          target: str('query') ? `「${str('query')}」` : '',
        };
      }
      if (tool === 'get_skill') {
        return {
          category: 'inspect',
          bucket: '文档检索',
          label: '加载官方 Skill',
          target: str('name') || str('skill'),
        };
      }
      return { category: 'inspect', bucket: '文档检索', label: '查阅文档', target: tool };
    }

    if (tool === 'device_list') {
      return { category: 'inspect', bucket: '设备探测', label: '列出设备', target: '' };
    }
    if (tool === 'device_probe') {
      const kind = str('kind') || 'summary';
      return {
        category: 'inspect',
        bucket: '设备探测',
        label: '探测板卡',
        target: PROBE_KIND_LABELS[kind] || kind,
      };
    }
    if (tool === 'device_fleet_probe') {
      return { category: 'inspect', bucket: '设备探测', label: '批量探测设备', target: '' };
    }
    if (tool === 'device_file_read') {
      return {
        category: 'inspect',
        bucket: '文件读取',
        label: '读取文件',
        target: shortPath(str('path')),
      };
    }
    if (tool === 'schematic_read') {
      return {
        category: 'inspect',
        bucket: '原理图分析',
        label: '分析原理图',
        target: shortPath(str('path') || str('file')),
      };
    }
    if (tool === 'device_connect') {
      const host = str('host') || str('deviceId');
      const user = str('user');
      return {
        category: 'action',
        bucket: '设备连接',
        label: '连接设备',
        target: user && host ? `${user}@${host}` : host,
      };
    }
    if (tool === 'device_file_write') {
      const isPatch = Boolean(args.patch || args.edits || str('mode') === 'patch');
      return {
        category: 'action',
        bucket: '文件写入',
        label: isPatch ? '修改文件' : '写入文件',
        target: shortPath(str('path')),
      };
    }
    if (tool === 'device_sync') {
      const dir = str('direction') === 'download' ? '←' : '→';
      const src = shortPath(str('localPath') || str('src') || '');
      const dst = shortPath(str('remotePath') || str('dst') || '');
      return {
        category: 'action',
        bucket: '目录同步',
        label: '同步文件',
        target: src && dst ? `${src} ${dir} ${dst}` : src || dst,
      };
    }
    if (tool === 'device_process') {
      const act = str('action') || 'manage';
      const name = str('name') || str('id') || summarizeCommand(str('command'));
      const actLabel =
        act === 'start'
          ? '启动后台进程'
          : act === 'stop'
            ? '停止后台进程'
            : act === 'logs'
              ? '查看进程日志'
              : '管理后台进程';
      return {
        category: act === 'logs' || act === 'status' || act === 'list' ? 'inspect' : 'action',
        bucket: '板端进程',
        label: actLabel,
        target: name,
      };
    }
    if (tool === 'device_exec') {
      const cmd = str('command') || ev.detail || '';
      const ro = isReadOnlyShellCommand(cmd);
      return {
        category: ro ? 'inspect' : 'action',
        bucket: ro ? '板端排查' : '板端执行',
        label: ro ? '板端排查' : '板端执行',
        target: summarizeCommand(cmd),
      };
    }

    return { category: 'action', bucket: '工具调用', label: tool, target: '' };
  }

  if (ev.kind === 'command') {
    const cmd = ev.detail || '';
    const ro = isReadOnlyShellCommand(cmd);
    return {
      category: ro ? 'inspect' : 'action',
      bucket: ro ? '本地排查' : '本地执行',
      label: ro ? '本地排查' : '本地执行',
      target: summarizeCommand(cmd),
    };
  }

  return {
    category: 'action',
    bucket: '文件变更',
    label: '修改文件',
    target: shortPath(ev.detail || ''),
  };
}

interface ActiveCall {
  summary: ToolSummary;
  startedAt: number;
  rawName: string;
}

interface InspectBatch {
  count: number;
  buckets: Map<string, number>;
  firstSummary: ToolSummary | null;
  startedAt: number;
  endedAt: number;
}

export interface ToolPresenterHooks {
  onPrintLine: (line: string) => void;
  onSpinnerText: (text: string) => void;
  getColumns: () => number;
}

/**
 * Scheme A ("Minimalist Collapsible") tool activity presenter:
 *  - While running: updates a single in-place spinner line (never spams lines).
 *  - Consecutive read-only / inspection steps collapse into 1 clean summary line.
 *  - Mutating / deploy actions render 1 crisp single-line record (no raw JSON).
 *  - Failures always surface immediately in red.
 */
export class ToolActivityPresenter {
  private mode: ToolDisplayMode;
  private hooks: ToolPresenterHooks;
  private activeCalls = new Map<string, ActiveCall>();
  private batch: InspectBatch | null = null;
  private totalStepsInTurn = 0;

  constructor(mode: ToolDisplayMode, hooks: ToolPresenterHooks) {
    this.mode = mode;
    this.hooks = hooks;
  }

  setMode(mode: ToolDisplayMode): void {
    this.mode = mode;
  }

  getMode(): ToolDisplayMode {
    return this.mode;
  }

  resetTurn(): void {
    this.activeCalls.clear();
    this.batch = null;
    this.totalStepsInTurn = 0;
  }

  private cols(): number {
    return Math.max(60, this.hooks.getColumns() || 90);
  }

  private formatActionLine(
    icon: string,
    label: string,
    target: string,
    durationMs: number,
    isError = false,
  ): string {
    const dur = formatDuration(durationMs);
    const maxTargetCols = Math.max(16, this.cols() - 26);
    const cleanTarget = target ? truncateVisual(target, maxTargetCols) : '';
    const labelColor = isError ? C.red : C.bold;
    const targetPart = cleanTarget ? `  ${isError ? C.red : C.dim}${cleanTarget}${C.reset}` : '';
    const durPart = `  ${C.dim}${dur}${C.reset}`;
    return `  ${icon} ${labelColor}${label}${C.reset}${targetPart}${durPart}`;
  }

  flushInspectBatch(): void {
    if (!this.batch || this.batch.count === 0) {
      this.batch = null;
      return;
    }
    const b = this.batch;
    this.batch = null;

    const elapsed = Math.max(1, b.endedAt - b.startedAt);
    const dur = formatDuration(elapsed);

    if (b.count === 1 && b.firstSummary) {
      const s = b.firstSummary;
      const targetPart = s.target
        ? `  ${truncateVisual(s.target, Math.max(16, this.cols() - 28))}`
        : '';
      this.hooks.onPrintLine(
        `  ${C.dim}⎿ ${s.label}${targetPart}  ${dur}${C.reset}`,
      );
      return;
    }

    const parts = Array.from(b.buckets.entries()).map(([k, v]) => `${k} ${v}`);
    const breakdown = truncateVisual(parts.join(' · '), Math.max(20, this.cols() - 32));
    this.hooks.onPrintLine(
      `  ${C.dim}⎿ 已完成 ${b.count} 步检查（${breakdown}）  ${dur}${C.reset}`,
    );
  }

  handleEvent(ev: ToolEvent): void {
    const now = Date.now();
    const callKey = ev.id || `${ev.name}:${this.totalStepsInTurn}`;

    if (ev.status === 'started') {
      const summary = classifyToolEvent(ev);
      this.activeCalls.set(callKey, { summary, startedAt: now, rawName: ev.name });

      // Flush prior inspection summary right before a real mutating action starts
      if (this.mode === 'compact' && summary.category === 'action' && this.batch) {
        this.flushInspectBatch();
      }

      const doneCount = this.batch?.count ?? 0;
      const prefix =
        this.mode === 'compact' && summary.category === 'inspect' && doneCount > 0
          ? `检查中 (已完 ${doneCount} 步) · `
          : '';
      const targetStr = summary.target
        ? ` ${truncateVisual(summary.target, Math.max(16, this.cols() - 34))}`
        : '';
      this.hooks.onSpinnerText(`${prefix}${summary.label}${targetStr}`);
      return;
    }

    const tracked = this.activeCalls.get(callKey);
    this.activeCalls.delete(callKey);
    const summary = tracked?.summary ?? classifyToolEvent(ev);
    const startedAt = tracked?.startedAt ?? now;
    const durationMs = Math.max(1, now - startedAt);
    this.totalStepsInTurn++;

    if (ev.status === 'failed') {
      this.flushInspectBatch();
      const errDetail = ev.outputSnippet
        ? `${summary.target ? `${summary.target} · ` : ''}${ev.outputSnippet}`
        : summary.target;
      this.hooks.onPrintLine(
        this.formatActionLine(`${C.red}⎿${C.reset}`, `${summary.label}失败`, errDetail, durationMs, true),
      );
      this.hooks.onSpinnerText('Moss 正在处理异常...');
      return;
    }

    // Completed
    if (this.mode === 'verbose') {
      const label = tracked?.rawName || ev.name;
      this.hooks.onPrintLine(
        this.formatActionLine(`${C.green}⎿${C.reset}`, label, summary.target || summary.label, durationMs),
      );
      this.hooks.onSpinnerText('Moss 正在思考...');
      return;
    }

    if (summary.category === 'inspect') {
      if (!this.batch) {
        this.batch = {
          count: 0,
          buckets: new Map(),
          firstSummary: summary,
          startedAt,
          endedAt: now,
        };
      }
      this.batch.count++;
      this.batch.endedAt = now;
      this.batch.buckets.set(summary.bucket, (this.batch.buckets.get(summary.bucket) ?? 0) + 1);
      this.hooks.onSpinnerText(`检查中 (已完 ${this.batch.count} 步) · 正在整理结果...`);
      return;
    }

    // Real action (write / sync / deploy / connect / process) -> 1 clean hanging line
    this.flushInspectBatch();
    this.hooks.onPrintLine(
      this.formatActionLine(`${C.green}⎿${C.reset}`, summary.label, summary.target, durationMs),
    );
    this.hooks.onSpinnerText('Moss 正在继续...');
  }
}
