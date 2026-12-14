/**
 * KiCad .kicad_sch 的只读几何网表恢复。
 *
 * 为什么自己解析而不是调 kicad-cli：桌面端不保证装 KiCad；s-expr 是纯文本，解析成本远低于
 * 安装/启动外部工具链。代价是「电气连接」只能按标签/导线/引脚坐标几何重建——KiCad 真值仍是
 * `kicad-cli sch export netlist`，两者冲突时以 netlist 为准（见 gaps）。
 */
import {
  atomAt,
  childOf,
  childrenOf,
  isList,
  listHead,
  parseSExpr,
  walkLists,
  type SExpr,
} from './sexpr.js';
import { SchematicReadError, type SchematicComponent, type SchematicNet, type SchematicPinRef } from './types.js';

interface LibPin {
  number: string;
  x: number;
  y: number;
}

interface LibSymbol {
  name: string;
  pins: LibPin[];
}

interface PlacedSymbol {
  libId: string | null;
  ref: string | null;
  value: string | null;
  at: { x: number; y: number };
  angle: number;
  mirror: string | null;
}

interface PlacedPin {
  ref: string;
  pin: string;
  x: number;
  y: number;
}

interface LabelPoint {
  name: string;
  kind: 'global' | 'local' | 'hierarchical';
  x: number;
  y: number;
}

interface WireSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface ParsedSchematic {
  format: string;
  units: string;
  components: SchematicComponent[];
  nets: SchematicNet[];
  degraded: boolean;
  gaps: string[];
  locators: string[];
}

const COORD_SCALE = 1000;
const ATTACH_TOLERANCE = 0.05;

function coordKey(x: number, y: number): string {
  return String(Math.round(x * COORD_SCALE)) + ',' + String(Math.round(y * COORD_SCALE));
}

function toNumber(atom: string | null): number | null {
  if (atom === null) return null;
  const parsed = Number(atom);
  return Number.isFinite(parsed) ? parsed : null;
}

function rotatePoint(point: { x: number; y: number }, angleDeg: number, mirror: string | null): { x: number; y: number } {
  let px = point.x;
  let py = point.y;
  if (mirror === 'x') py = -py;
  if (mirror === 'y') px = -px;
  const radians = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  // KiCad 文件坐标 Y 轴向下：屏幕逆时针旋转对应 [[cos, sin], [-sin, cos]]。
  return { x: px * cos + py * sin, y: -px * sin + py * cos };
}

class DisjointSet {
  private readonly parent = new Map<string, string>();

  find(key: string): string {
    const parent = this.parent.get(key);
    if (parent === undefined) {
      this.parent.set(key, key);
      return key;
    }
    if (parent === key) return key;
    const root = this.find(parent);
    this.parent.set(key, root);
    return root;
  }

  union(a: string, b: string): void {
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA !== rootB) this.parent.set(rootB, rootA);
  }
}

function pointOnSegment(x: number, y: number, segment: WireSegment): boolean {
  const dx = segment.x2 - segment.x1;
  const dy = segment.y2 - segment.y1;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return Math.hypot(x - segment.x1, y - segment.y1) <= ATTACH_TOLERANCE;
  const t = ((x - segment.x1) * dx + (y - segment.y1) * dy) / lengthSquared;
  if (t < 0 || t > 1) return false;
  return Math.hypot(x - (segment.x1 + t * dx), y - (segment.y1 + t * dy)) <= ATTACH_TOLERANCE;
}

function readLibSymbols(root: SExpr): Map<string, LibSymbol> {
  const symbols = new Map<string, LibSymbol>();
  for (const container of childrenOf(root, 'lib_symbols')) {
    for (const libSymbol of childrenOf(container, 'symbol')) {
      const name = atomAt(libSymbol, 1);
      if (!name) continue;
      const pins: LibPin[] = [];
      walkLists(libSymbol, (list) => {
        if (listHead(list) !== 'pin') return;
        const at = childOf(list, 'at');
        const x = toNumber(atomAt(at ?? [], 1));
        const y = toNumber(atomAt(at ?? [], 2));
        const number = atomAt(childOf(list, 'number') ?? [], 1);
        if (x === null || y === null || !number) return;
        pins.push({ number, x, y });
      });
      symbols.set(name, { name, pins });
    }
  }
  return symbols;
}

function readProperties(node: SExpr): Map<string, string> {
  const properties = new Map<string, string>();
  for (const property of childrenOf(node, 'property')) {
    const name = atomAt(property, 1);
    const value = atomAt(property, 2);
    if (name && value !== null) properties.set(name, value);
  }
  return properties;
}

function readPlacedSymbols(root: SExpr): PlacedSymbol[] {
  const symbols: PlacedSymbol[] = [];
  for (const node of childrenOf(root, 'symbol')) {
    const libId = atomAt(childOf(node, 'lib_id') ?? [], 1);
    const at = childOf(node, 'at');
    const angle = toNumber(atomAt(at ?? [], 3)) ?? 0;
    const mirror = atomAt(childOf(node, 'mirror') ?? [], 1);
    const properties = readProperties(node);
    symbols.push({
      libId,
      ref: properties.get('Reference') ?? null,
      value: properties.get('Value') ?? null,
      at: {
        x: toNumber(atomAt(at ?? [], 1)) ?? 0,
        y: toNumber(atomAt(at ?? [], 2)) ?? 0,
      },
      angle,
      mirror,
    });
  }
  return symbols;
}

function readWires(root: SExpr): WireSegment[] {
  const wires: WireSegment[] = [];
  for (const wire of childrenOf(root, 'wire')) {
    const points = childOf(wire, 'pts');
    const xy = points ? childrenOf(points, 'xy') : [];
    const [first, second] = xy;
    if (!first || !second) continue;
    const x1 = toNumber(atomAt(first, 1));
    const y1 = toNumber(atomAt(first, 2));
    const x2 = toNumber(atomAt(second, 1));
    const y2 = toNumber(atomAt(second, 2));
    if (x1 === null || y1 === null || x2 === null || y2 === null) continue;
    wires.push({ x1, y1, x2, y2 });
  }
  return wires;
}

function readPoints(root: SExpr, head: string): Array<{ x: number; y: number }> {
  const points: Array<{ x: number; y: number }> = [];
  for (const node of childrenOf(root, head)) {
    const at = childOf(node, 'at');
    const x = toNumber(atomAt(at ?? [], 1));
    const y = toNumber(atomAt(at ?? [], 2));
    if (x === null || y === null) continue;
    points.push({ x, y });
  }
  return points;
}

function readLabels(root: SExpr): LabelPoint[] {
  const labels: LabelPoint[] = [];
  const heads: Array<{ head: string; kind: LabelPoint['kind'] }> = [
    { head: 'global_label', kind: 'global' },
    { head: 'hierarchical_label', kind: 'hierarchical' },
    { head: 'label', kind: 'local' },
  ];
  for (const { head, kind } of heads) {
    for (const node of childrenOf(root, head)) {
      const name = atomAt(node, 1);
      const at = childOf(node, 'at');
      const x = toNumber(atomAt(at ?? [], 1));
      const y = toNumber(atomAt(at ?? [], 2));
      if (!name || x === null || y === null) continue;
      labels.push({ name, kind, x, y });
    }
  }
  return labels;
}

export function parseKicadSchematic(source: string, fileLabel: string): ParsedSchematic {
  const roots = parseSExpr(source);
  const root = roots.find((node) => isList(node) && listHead(node) === 'kicad_sch')
    ?? roots.find((node) => isList(node));
  if (!root || !isList(root)) {
    throw new SchematicReadError('E_UNSUPPORTED', '文件不是 KiCad s-expression（缺少 kicad_sch 根节点）');
  }

  const libSymbols = readLibSymbols(root);
  const wires = readWires(root);
  const junctions = readPoints(root, 'junction');
  const labels = readLabels(root);
  const hasChildSheets = childrenOf(root, 'sheet').length > 0;
  const hasHierarchicalLabels = labels.some((label) => label.kind === 'hierarchical');
  const dsu = new DisjointSet();
  const missingLibs = new Set<string>();
  const placedPins: PlacedPin[] = [];
  const powerLabels: LabelPoint[] = [];
  const components: SchematicComponent[] = [];
  let transformedSymbols = 0;

  for (const wire of wires) dsu.union(coordKey(wire.x1, wire.y1), coordKey(wire.x2, wire.y2));

  for (const instance of readPlacedSymbols(root)) {
    const libId = instance.libId ?? '';
    const lib = libId ? libSymbols.get(libId) : undefined;
    if (libId && !lib) {
      missingLibs.add(libId);
      continue;
    }
    if (instance.angle % 360 !== 0 || instance.mirror) transformedSymbols += 1;
    const isPower = libId.startsWith('power:') || (instance.ref ?? '').startsWith('#');
    const pins = lib?.pins ?? [];
    for (const pin of pins) {
      const rotated = rotatePoint({ x: pin.x, y: pin.y }, instance.angle, instance.mirror);
      const x = instance.at.x + rotated.x;
      const y = instance.at.y + rotated.y;
      if (isPower) {
        const name = (instance.value ?? instance.ref ?? '').trim();
        if (name) powerLabels.push({ name, kind: 'global', x, y });
        continue;
      }
      if (!instance.ref || instance.ref.includes('?')) continue;
      placedPins.push({ ref: instance.ref, pin: pin.number, x, y });
    }
    if (!isPower && instance.ref && !instance.ref.includes('?')) {
      components.push({
        ref: instance.ref,
        ...(instance.value ? { value: instance.value } : {}),
        sheet: fileLabel,
      });
    }
  }

  const attach = (x: number, y: number): string => {
    const pointKey = coordKey(x, y);
    dsu.find(pointKey);
    for (const wire of wires) {
      if (pointOnSegment(x, y, wire)) dsu.union(pointKey, coordKey(wire.x1, wire.y1));
    }
    return pointKey;
  };

  for (const pin of placedPins) attach(pin.x, pin.y);
  for (const label of labels) attach(label.x, label.y);
  for (const label of powerLabels) attach(label.x, label.y);
  for (const junction of junctions) {
    const junctionKey = coordKey(junction.x, junction.y);
    for (const wire of wires) {
      if (pointOnSegment(junction.x, junction.y, wire)) {
        dsu.union(junctionKey, coordKey(wire.x1, wire.y1));
      }
    }
  }

  // Within this sheet, equal names connect every label kind, not only globals.
  // Join coordinates before grouping so aliases also connect transitively.
  const namedPoints = new Map<string, string>();
  for (const label of [...labels, ...powerLabels]) {
    const name = label.name.trim();
    if (!name) continue;
    const point = coordKey(label.x, label.y);
    const previous = namedPoints.get(name);
    if (previous === undefined) namedPoints.set(name, point);
    else dsu.union(previous, point);
  }

  interface NetGroup {
    pins: SchematicPinRef[];
    names: Array<{ name: string; kind: LabelPoint['kind'] }>;
  }

  const groups = new Map<string, NetGroup>();
  const groupFor = (pointKey: string): NetGroup => {
    const rootKey = dsu.find(pointKey);
    let group = groups.get(rootKey);
    if (!group) {
      group = { pins: [], names: [] };
      groups.set(rootKey, group);
    }
    return group;
  };

  for (const pin of placedPins) groupFor(coordKey(pin.x, pin.y)).pins.push({ ref: pin.ref, pin: pin.pin });
  for (const label of [...labels, ...powerLabels]) {
    const name = label.name.trim();
    if (!name) continue;
    groupFor(coordKey(label.x, label.y)).names.push({ name, kind: label.kind });
  }

  const mergedGroups = [...groups.values()].filter((group) => group.pins.length || group.names.length);

  const priority: Record<LabelPoint['kind'], number> = { global: 0, local: 1, hierarchical: 2 };
  const nets: SchematicNet[] = mergedGroups.map((group, index) => {
    const sortedNames = [...group.names].sort((left, right) => {
      const delta = priority[left.kind] - priority[right.kind];
      return delta !== 0 ? delta : left.name.localeCompare(right.name);
    });
    const name = sortedNames[0]?.name ?? 'unnamed#' + String(index);
    const seen = new Set<string>();
    const members: SchematicPinRef[] = [];
    for (const pin of group.pins) {
      const key = pin.ref + '.' + pin.pin;
      const dedupe = name + '::' + key;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      members.push(pin);
    }
    members.sort((left, right) => left.ref.localeCompare(right.ref) || left.pin.localeCompare(right.pin, undefined, { numeric: true }));
    return { name, members };
  }).sort((left, right) => left.name.localeCompare(right.name));

  const gaps: string[] = [];
  if (wires.length === 0) {
    gaps.push('未找到 wire/junction：该文件可能只含符号或由 netlist/PDF 导出，pin-net 关系不完整');
  }
  if (missingLibs.size > 0) {
    gaps.push('缺少 lib_symbols 定义: ' + [...missingLibs].sort().join(', ') + '，相关引脚未解析');
  }
  if (transformedSymbols > 0) {
    gaps.push('含旋转/镜像符号，按 KiCad 旋转矩阵近似；与 kicad-cli netlist 冲突时以 netlist 为准');
  }
  if (hasChildSheets) {
    gaps.push('含子原理图 sheet：只解析当前页，未展开子页及 sheet pin 连接；完整连接请提供 kicad-cli 导出的 netlist');
  }
  if (hasHierarchicalLabels) {
    gaps.push('含 hierarchical_label：当前页内同名标签已连接，但未确认父页 sheet pin 连接；完整连接请提供 kicad-cli 导出的 netlist');
  }
  if (components.length === 0) {
    gaps.push('未识别到器件：Reference 缺失或全部隐藏');
  }
  if (nets.length === 0) {
    gaps.push('未恢复任何网络');
  }

  components.sort((left, right) => left.ref.localeCompare(right.ref, undefined, { numeric: true }));

  return {
    format: 'kicad_sch',
    units: 'mm',
    components,
    nets,
    degraded: wires.length === 0 || missingLibs.size > 0 || components.length === 0 || hasChildSheets || hasHierarchicalLabels,
    gaps,
    locators: [
      fileLabel + ' (symbols=' + String(components.length) + ', wires=' + String(wires.length) + ', labels=' + String(labels.length + powerLabels.length) + ')',
    ],
  };
}

function readNetlistComponents(root: SExpr): SchematicComponent[] {
  const components: SchematicComponent[] = [];
  for (const container of childrenOf(root, 'components')) {
    for (const comp of childrenOf(container, 'comp')) {
      const ref = atomAt(childOf(comp, 'ref') ?? [], 1) ?? atomAt(comp, 1);
      const value = atomAt(childOf(comp, 'value') ?? [], 1) ?? undefined;
      if (!ref) continue;
      components.push({ ref, ...(value ? { value } : {}) });
    }
  }
  return components;
}

/** KiCad 8 导出的 .net（export/nets/...）网表：pin-net 关系是权威真值，不做几何推断。 */
export function parseKicadNetlist(source: string, fileLabel: string): ParsedSchematic {
  const roots = parseSExpr(source);
  const root = roots.find((node) => isList(node) && listHead(node) === 'export')
    ?? roots.find((node) => isList(node));
  if (!root || !isList(root)) {
    throw new SchematicReadError('E_UNSUPPORTED', '文件不是 KiCad 网表 s-expression（缺少 export 根节点）');
  }

  const components = readNetlistComponents(root);
  const nets: SchematicNet[] = [];
  const walkNet = (node: SExpr): void => {
    if (listHead(node) !== 'net') return;
    const name = atomAt(childOf(node, 'name') ?? [], 1) ?? '';
    const members: SchematicPinRef[] = [];
    for (const pinNode of childrenOf(node, 'node')) {
      const ref = atomAt(childOf(pinNode, 'ref') ?? [], 1);
      const pin = atomAt(childOf(pinNode, 'pin') ?? [], 1);
      if (!ref || !pin) continue;
      members.push({ ref, pin });
    }
    members.sort((left, right) => left.ref.localeCompare(right.ref) || left.pin.localeCompare(right.pin, undefined, { numeric: true }));
    nets.push({ name: name || 'unnamed#' + String(nets.length), members });
  };
  const netContainers = childrenOf(root, 'nets');
  if (netContainers.length > 0) {
    for (const container of netContainers) {
      for (const netNode of childrenOf(container, 'net')) walkNet(netNode);
    }
  } else {
    walkLists(root, walkNet);
  }

  components.sort((left, right) => left.ref.localeCompare(right.ref, undefined, { numeric: true }));
  nets.sort((left, right) => left.name.localeCompare(right.name));

  const gaps: string[] = [];
  if (nets.length === 0) gaps.push('网表中未找到 net 节点');
  if (components.length === 0) gaps.push('网表未包含 components 段（仅 net 归属可用）');

  return {
    format: 'kicad_netlist',
    units: 'mm',
    components,
    nets,
    degraded: nets.length === 0,
    gaps,
    locators: [fileLabel + ' (nets=' + String(nets.length) + ', components=' + String(components.length) + ')'],
  };
}
