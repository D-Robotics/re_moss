/**
 * PDF 原理图的文本层读取。
 *
 * 复用仓内已有 unpdf（安装包体积已支付），只取文本层：矢量 PDF（KiCad Plot 默认输出）的网标、
 * 引脚名、位号都是真文本；扫描件没有文本层 → E_NO_TEXT_LAYER，由调用方引导图片识别，绝不猜。
 */
import {
  SchematicReadError,
  classifyKeyIo,
  classifyPowerRail,
  type SchematicComponent,
  type SchematicNet,
} from './types.js';
import type { ParsedSchematic } from './kicad.js';

type ExtractText = (
  data: Uint8Array,
  options?: Record<string, unknown>,
) => Promise<{ text: string | string[]; totalPages: number }>;

let extractTextImpl: ExtractText | null | undefined;

async function loadExtractText(): Promise<ExtractText | null> {
  if (extractTextImpl !== undefined) return extractTextImpl;
  try {
    const pkg = 'unpdf';
    const module = (await import(pkg)) as { extractText?: ExtractText };
    extractTextImpl = module.extractText ?? null;
  } catch {
    extractTextImpl = null;
  }
  return extractTextImpl;
}

const TOKEN_SPLIT_RE = /[^\s,;:|/\\()[\]{}<>"'=*]+/g;
const REF_RE = /^[A-Z]{1,4}[0-9]{1,3}$/;

export async function parsePdfSchematic(buffer: Buffer, fileLabel: string): Promise<ParsedSchematic> {
  const extractText = await loadExtractText();
  if (!extractText) {
    throw new SchematicReadError('E_UNSUPPORTED', 'unpdf 不可用，无法读取 PDF 文本层');
  }
  const result = await extractText(new Uint8Array(buffer), { mergePages: false });
  const pages = Array.isArray(result.text) ? result.text : [String(result.text ?? '')];
  if (pages.every((page) => !String(page ?? '').trim())) {
    throw new SchematicReadError(
      'E_NO_TEXT_LAYER',
      'PDF 无可提取文本层（扫描图或纯图形）。请改用图片视觉（attachment_describe_image / 原生图片输入），或提供 KiCad/SVG 源文件',
    );
  }

  const claimedRefs = new Set<string>();
  const components: SchematicComponent[] = [];
  const netNames = new Set<string>();
  const keyIo = new Set<string>();
  const locators: string[] = [];

  pages.forEach((page, index) => {
    const pageNumber = index + 1;
    const tokens = String(page ?? '').match(TOKEN_SPLIT_RE) ?? [];
    let pageHits = 0;
    for (const token of tokens) {
      const cleaned = token.trim();
      if (!cleaned) continue;
      if (classifyPowerRail(cleaned).rail) {
        netNames.add(cleaned);
        pageHits += 1;
        continue;
      }
      if (classifyKeyIo(cleaned)) {
        keyIo.add(cleaned);
        pageHits += 1;
        continue;
      }
      if (REF_RE.test(cleaned) && !claimedRefs.has(cleaned)) {
        claimedRefs.add(cleaned);
        components.push({ ref: cleaned, sheet: fileLabel + '#page=' + String(pageNumber) });
        pageHits += 1;
      }
    }
    if (pageHits > 0) locators.push('page=' + String(pageNumber) + ' tokens=' + String(pageHits));
  });

  if (locators.length === 0) {
    locators.push('page=1');
  }

  const nets: SchematicNet[] = [...netNames]
    .sort((left, right) => left.localeCompare(right))
    .map((name) => ({ name, members: [] }));

  components.sort((left, right) => left.ref.localeCompare(right.ref, undefined, { numeric: true }));

  const gaps: string[] = [];
  if (keyIo.size > 0) {
    gaps.push('PDF 文本层无坐标与连线，关键 IO 仅按网名识别，真实 pin 归属需 netlist/SVG 复核');
  }
  if (nets.length > 0) {
    gaps.push('PDF 文本层无法恢复 net → pin 连接：powerRails.members 与 nets.members 为空，禁止据此断言引脚连接');
  }
  if (components.length === 0) {
    gaps.push('未识别到器件位号（PDF 可能是图片或位号被转成路径）');
  }
  gaps.push('扫描版 PDF 请改用 attachment_describe_image 或提供 KiCad/SVG 源文件');

  return {
    format: 'pdf',
    units: 'unknown',
    components,
    nets,
    degraded: true,
    gaps,
    locators,
  };
}
