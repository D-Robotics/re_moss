/**
 * SVG 原理图的文本节点读取。
 *
 * KiCad/Altium 导出 SVG 时，网标与位号通常是真实 <text> 节点（若被转成 <path> 则只剩图形，
 * 会体现在 gaps 里）。SVG 没有电气语义，这里只做「坐标邻近聚类 → 文本候选网络」，
 * 输出必然 degraded，要求调用方交叉核对。
 */
import { classifyKeyIo, classifyPowerRail, type SchematicComponent, type SchematicNet, type SchematicPinRef } from './types.js';
import type { ParsedSchematic } from './kicad.js';

interface TextNode {
  text: string;
  x: number;
  y: number;
}

const TEXT_TAG_RE = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
const TSPAN_ATTR_RE = /<tspan\b([^>]*)>/i;

const CLUSTER_MAX_DX = 60;
const CLUSTER_MAX_DY = 24;

const REF_RE = /^[A-Z]{1,4}[0-9]{1,3}$/;

class DisjointSet {
  private readonly parent = new Map<number, number>();

  find(index: number): number {
    const parent = this.parent.get(index);
    if (parent === undefined) {
      this.parent.set(index, index);
      return index;
    }
    if (parent === index) return index;
    const root = this.find(parent);
    this.parent.set(index, root);
    return root;
  }

  union(left: number, right: number): void {
    const rootLeft = this.find(left);
    const rootRight = this.find(right);
    if (rootLeft !== rootRight) this.parent.set(rootRight, rootLeft);
  }
}

function decodeEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ');
}

function readCoordinate(attrs: string, axis: 'x' | 'y'): number | null {
  const match = new RegExp('\\b' + axis + '\\s*=\\s*"([^"]*)"', 'i').exec(attrs);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

function collectTextNodes(source: string): TextNode[] {
  const nodes: TextNode[] = [];
  TEXT_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TEXT_TAG_RE.exec(source)) !== null) {
    const tagAttrs = match[1] ?? '';
    const inner = match[2] ?? '';
    const text = decodeEntities(inner.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const tspan = TSPAN_ATTR_RE.exec(inner);
    const coordAttrs = tagAttrs + ' ' + (tspan?.[1] ?? '');
    const x = readCoordinate(coordAttrs, 'x');
    const y = readCoordinate(coordAttrs, 'y');
    if (x === null || y === null) continue;
    nodes.push({ text, x, y });
  }
  return nodes;
}

export function parseSvgSchematic(source: string, fileLabel: string): ParsedSchematic {
  const nodes = collectTextNodes(source);
  if (nodes.length === 0) {
    return {
      format: 'svg',
      units: 'px',
      components: [],
      nets: [],
      degraded: true,
      gaps: [
        'SVG 中没有可读 <text> 节点（文字可能已转成 <path>）',
        '需改用图片视觉（attachment_describe_image / 原生图片输入），或提供 KiCad/PDF 源文件',
      ],
      locators: [fileLabel + ' (texts=0)'],
    };
  }

  const dsu = new DisjointSet();
  for (let left = 0; left < nodes.length; left += 1) {
    for (let right = left + 1; right < nodes.length; right += 1) {
      if (Math.abs(nodes[left].x - nodes[right].x) <= CLUSTER_MAX_DX
        && Math.abs(nodes[left].y - nodes[right].y) <= CLUSTER_MAX_DY) {
        dsu.union(left, right);
      }
    }
  }

  const clusters = new Map<number, TextNode[]>();
  nodes.forEach((node, index) => {
    const root = dsu.find(index);
    const bucket = clusters.get(root) ?? [];
    bucket.push(node);
    clusters.set(root, bucket);
  });

  const components: SchematicComponent[] = [];
  const nets: SchematicNet[] = [];
  const seenRefs = new Set<string>();

  for (const bucket of clusters.values()) {
    const refs = bucket.map((node) => node.text).filter((text) => REF_RE.test(text));
    const railNames = bucket.map((node) => node.text)
      .filter((text) => classifyPowerRail(text).rail || classifyKeyIo(text) !== null)
      .filter((text) => !REF_RE.test(text));
    const valueCandidates = bucket.map((node) => node.text)
      .filter((text) => !REF_RE.test(text) && !classifyPowerRail(text).rail && classifyKeyIo(text) === null);

    for (const ref of refs) {
      if (seenRefs.has(ref)) continue;
      seenRefs.add(ref);
      components.push({
        ref,
        ...(valueCandidates[0] ? { value: valueCandidates[0] } : {}),
        sheet: fileLabel,
      });
    }

    const name = railNames.sort((left, right) => {
      const leftRail = classifyPowerRail(left).rail ? 0 : 1;
      const rightRail = classifyPowerRail(right).rail ? 0 : 1;
      return leftRail !== rightRail ? leftRail - rightRail : left.localeCompare(right);
    })[0];
    if (!name) continue;
    const members: SchematicPinRef[] = refs.map((ref) => ({ ref, pin: '?' }));
    nets.push({ name, members });
  }

  components.sort((left, right) => left.ref.localeCompare(right.ref, undefined, { numeric: true }));
  nets.sort((left, right) => left.name.localeCompare(right.name));

  const gaps: string[] = [
    'SVG 文本节点不含电气语义：net 归属由坐标邻近启发式推断，可能把邻近但未连接的文本聚到一起',
    '未解析 <path>/<line> 图形与 group transform，连线与跨组网络可能缺失',
    'pin 号无法从文本恢复（members 中 pin 为 "?"），需 netlist/PDF 或视觉复核',
  ];
  if (components.length === 0) gaps.push('未识别到器件位号');

  return {
    format: 'svg',
    units: 'px',
    components,
    nets,
    degraded: true,
    gaps,
    locators: [fileLabel + ' (texts=' + String(nodes.length) + ', clusters=' + String(clusters.size) + ')'],
  };
}
