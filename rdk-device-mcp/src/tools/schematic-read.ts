import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { parseKicadNetlist, parseKicadSchematic, type ParsedSchematic } from '../schematic/kicad.js';
import { parsePdfSchematic } from '../schematic/pdf.js';
import { parseSvgSchematic } from '../schematic/svg.js';
import {
  SCHEMATIC_MAX_BYTES,
  SchematicReadError,
  buildKeyIo,
  buildPowerRails,
  type SchematicDialect,
  type SchematicEvidence,
  type SchematicFocus,
  type SchematicReadResult,
} from '../schematic/types.js';

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif', '.tiff']);
const KICAD_EXTENSIONS = new Set(['.kicad_sch', '.kicad_net', '.net']);

export interface SchematicReadInput {
  path: string;
  workspace_dir?: string;
  dialect?: SchematicDialect;
  focus?: SchematicFocus;
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

function resolveSafePath(rawPath: string, workspaceDir: string): string {
  if (!rawPath?.trim()) {
    throw new SchematicReadError('E_NOT_FOUND', 'path cannot be empty');
  }
  const root = path.resolve(workspaceDir);
  const candidate = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(root, rawPath);
  if (!isInside(root, candidate)) {
    throw new SchematicReadError('E_OUTSIDE_WORKSPACE', `path must stay inside workspace (${root}): ${rawPath}`);
  }
  let realCandidate: string;
  try {
    realCandidate = fsSync.realpathSync(candidate);
  } catch {
    throw new SchematicReadError('E_NOT_FOUND', `file not found: ${rawPath}`);
  }
  let realRoot = root;
  try {
    realRoot = fsSync.realpathSync(root);
  } catch {
    // keep lexical root
  }
  if (!isInside(realRoot, realCandidate)) {
    throw new SchematicReadError('E_OUTSIDE_WORKSPACE', `symlink resolves outside workspace: ${rawPath}`);
  }
  const stat = fsSync.statSync(realCandidate);
  if (!stat.isFile()) {
    throw new SchematicReadError('E_NOT_FOUND', `not a regular file: ${rawPath}`);
  }
  if (stat.size > SCHEMATIC_MAX_BYTES) {
    throw new SchematicReadError(
      'E_TOO_LARGE',
      `file size ${stat.size} bytes exceeds ${SCHEMATIC_MAX_BYTES}-byte (8MB) limit`,
    );
  }
  return realCandidate;
}

function detectFormat(filePath: string, head: Buffer, dialect: SchematicDialect): string {
  const ext = path.extname(filePath).toLowerCase();
  if (dialect === 'kicad' || KICAD_EXTENSIONS.has(ext)) {
    return ext === '.kicad_net' || ext === '.net' ? 'kicad_net' : 'kicad_sch';
  }
  if (dialect === 'pdf' || ext === '.pdf' || head.subarray(0, 4).toString('ascii') === '%PDF') {
    return 'pdf';
  }
  if (dialect === 'svg' || ext === '.svg' || head.toString('utf8', 0, 512).includes('<svg')) {
    return 'svg';
  }
  if (dialect === 'image' || IMAGE_EXTENSIONS.has(ext)) {
    return 'image';
  }
  const textHead = head.toString('utf8', 0, 512).trimStart();
  if (textHead.startsWith('(kicad_sch')) return 'kicad_sch';
  if (textHead.startsWith('(export')) return 'kicad_net';
  throw new SchematicReadError('E_UNSUPPORTED', `unsupported schematic format: ${ext || 'unknown'}`);
}

export async function handleSchematicRead(input: SchematicReadInput): Promise<string> {
  try {
    const ws = input.workspace_dir?.trim() || process.cwd();
    const resolved = resolveSafePath(input.path, ws);
    const label = path.basename(resolved);
    const buffer = await fs.readFile(resolved);
    const format = detectFormat(resolved, buffer.subarray(0, 1024), input.dialect ?? 'auto');

    let parsed: ParsedSchematic;
    let method: SchematicEvidence['method'];
    if (format === 'kicad_sch') {
      parsed = parseKicadSchematic(buffer.toString('utf8'), label);
      method = 'kicad_sch_sexpr';
    } else if (format === 'kicad_net') {
      parsed = parseKicadNetlist(buffer.toString('utf8'), label);
      method = 'kicad_sch_sexpr';
    } else if (format === 'svg') {
      parsed = parseSvgSchematic(buffer.toString('utf8'), label);
      method = 'svg_text_proximity';
    } else if (format === 'pdf') {
      parsed = await parsePdfSchematic(buffer, label);
      method = 'pdf_text_layer';
    } else {
      parsed = {
        format: 'image',
        units: 'px',
        components: [],
        nets: [],
        degraded: true,
        gaps: ['raster image schematic cannot be electrically parsed; inspect visually with view_image'],
        locators: [`${label} (${buffer.length} bytes)`],
      };
      method = 'none';
    }

    const powerRails = buildPowerRails(parsed.nets);
    const keyIo = buildKeyIo(parsed.nets);
    const focus = input.focus ?? 'all';
    const result: SchematicReadResult = {
      schema: 'rdk.schematic.read.v1',
      format: parsed.format,
      units: parsed.units,
      components: focus === 'all' ? parsed.components : [],
      nets: focus === 'all' || focus === 'nets' ? parsed.nets : [],
      powerRails: focus === 'all' || focus === 'power' ? powerRails : [],
      keyIo: focus === 'all' || focus === 'io' ? keyIo : [],
      evidence: parsed.locators.map((locator) => ({
        method,
        locator,
        confidence: parsed.degraded ? 0.3 : 0.95,
      })),
      degraded: parsed.degraded,
      gaps: parsed.gaps,
    };
    return JSON.stringify(result, null, 2);
  } catch (err) {
    if (err instanceof SchematicReadError) {
      return `Error (${err.code}): ${err.message}`;
    }
    return `Error: schematic_read: ${err instanceof Error ? err.message : String(err)}`;
  }
}
