/**
 * `schematic_read` 的共享契约。
 *
 * 设计约束：
 * - 只读：输入只允许任务工作区内的路径，输出只含从文件本身恢复的证据，不做跨文件推测。
 * - 诚实降级：几何/文本层恢复不出电气连接时用 `degraded` + `gaps` 明说边界，禁止编造 net。
 */
export const SCHEMATIC_READ_SCHEMA = 'rdk.schematic.read.v1' as const;

/** 8MB：足够容纳一块 X5 载板的单页 KiCad/PDF，又能避免把 1GB 板卡手册读进上下文。 */
export const SCHEMATIC_MAX_BYTES = 8 * 1024 * 1024;

export type SchematicDialect = 'auto' | 'kicad' | 'pdf' | 'svg' | 'image';
export type SchematicFocus = 'nets' | 'power' | 'io' | 'all';

export interface SchematicPinRef {
  ref: string;
  pin: string;
}

export interface SchematicComponent {
  ref: string;
  value?: string;
  sheet?: string;
}

export interface SchematicNet {
  name: string;
  members: SchematicPinRef[];
}

export interface SchematicPowerRail {
  name: string;
  voltage?: string;
  members: SchematicPinRef[];
}

export interface SchematicKeyIo {
  name: string;
  kind: string;
  members: SchematicPinRef[];
}

export interface SchematicEvidence {
  method: 'kicad_sch_sexpr' | 'svg_text_proximity' | 'pdf_text_layer' | 'none';
  locator: string;
  confidence: number;
}

export interface SchematicReadResult {
  schema: typeof SCHEMATIC_READ_SCHEMA;
  format: string;
  units: string;
  components: SchematicComponent[];
  nets: SchematicNet[];
  powerRails: SchematicPowerRail[];
  keyIo: SchematicKeyIo[];
  evidence: SchematicEvidence[];
  degraded: boolean;
  gaps: string[];
}

export type SchematicErrorCode =
  | 'E_UNSUPPORTED'
  | 'E_TOO_LARGE'
  | 'E_NO_TEXT_LAYER'
  | 'E_NOT_FOUND'
  | 'E_OUTSIDE_WORKSPACE';

export class SchematicReadError extends Error {
  readonly code: SchematicErrorCode;

  constructor(code: SchematicErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'SchematicReadError';
    this.code = code;
  }
}

const POWER_RAIL_RE = /^(?:\+?\d+V\d*|VCC|VDD|VDDIO|VBUS|VIN|GND|AGND|DGND|GNDA|EARTH|VSS)$/i;
const KEY_IO_RULES: Array<{ kind: string; re: RegExp }> = [
  { kind: 'i2c', re: /(?:^|_)(?:I2C|IIC)\d*|(?:^|_)(?:SDA|SCL)\d*(?:$|_)/i },
  { kind: 'uart', re: /(?:^|_)(?:UART|TXD?|RXD?)\d*(?:$|_)/i },
  { kind: 'spi', re: /(?:^|_)(?:SPI|MOSI|MISO|SCLK|SCK|CS)\d*(?:$|_)/i },
  { kind: 'can', re: /(?:^|_)(?:CAN|CANH|CANL|CAN_TX|CAN_RX)\d*(?:$|_)/i },
  { kind: 'usb', re: /(?:^|_)(?:USB|DP|DM|D_P|D_N)(?:$|_|\d)/i },
  { kind: 'enable', re: /(?:^|_)(?:EN|ENABLE|RESET|RST|BOOT|PWR_EN|PS_EN)(?:$|_|\d)/i },
  { kind: 'debug', re: /(?:^|_)(?:SWD|SWCLK|SWDIO|JTAG|TCK|TMS|TDI|TDO|TRST)(?:$|_)/i },
  { kind: 'gpio', re: /(?:^|_)(?:GPIO|IO|PIN)\d+/i },
];

function railVoltage(name: string): string | undefined {
  const normalized = name.replace(/^\+/, '').toUpperCase();
  if (normalized === 'GND' || normalized === 'AGND' || normalized === 'DGND' || normalized === 'VSS') {
    return '0V';
  }
  if (normalized === 'VCC' || normalized === 'VDD' || normalized === 'VDDIO' || normalized === 'VBUS' || normalized === 'VIN') {
    return undefined;
  }
  const match = /^(\d+)V(\d*)$/.exec(normalized);
  if (!match) return undefined;
  return match[2] ? `${match[1]}.${match[2]}V` : `${match[1]}V`;
}

export function classifyPowerRail(name: string): { rail: boolean; voltage?: string } {
  if (!POWER_RAIL_RE.test(name.trim())) return { rail: false };
  return { rail: true, voltage: railVoltage(name.trim()) };
}

export function classifyKeyIo(name: string): string | null {
  // 纯电源网不重复算成 IO。
  if (POWER_RAIL_RE.test(name.trim())) return null;
  for (const rule of KEY_IO_RULES) {
    if (rule.re.test(name)) return rule.kind;
  }
  return null;
}

export function buildPowerRails(nets: readonly SchematicNet[]): SchematicPowerRail[] {
  const rails: SchematicPowerRail[] = [];
  for (const net of nets) {
    const classified = classifyPowerRail(net.name);
    if (!classified.rail) continue;
    rails.push({
      name: net.name,
      ...(classified.voltage ? { voltage: classified.voltage } : {}),
      members: net.members,
    });
  }
  return rails;
}

export function buildKeyIo(nets: readonly SchematicNet[]): SchematicKeyIo[] {
  const keyIo: SchematicKeyIo[] = [];
  for (const net of nets) {
    const kind = classifyKeyIo(net.name);
    if (!kind) continue;
    keyIo.push({ name: net.name, kind, members: net.members });
  }
  return keyIo;
}
