/**
 * 最小 KiCad s-expression 解析器（只读，无第三方依赖）。
 *
 * KiCad 的 .kicad_sch / .net 都是 sexpr：atom + 引号字符串 + 嵌套列表。这里只做词法与树构造，
 * 语义（label/symbol/pin/wire）由 `kicad.ts` 负责，方便把格式差异关在一个模块里。
 */
export type SExpr = string | SExpr[];

export function parseSExpr(input: string): SExpr[] {
  const roots: SExpr[] = [];
  const stack: SExpr[][] = [roots];
  let index = 0;
  while (index < input.length) {
    const char = input[index];
    if (char === '(') {
      const list: SExpr[] = [];
      stack[stack.length - 1].push(list);
      stack.push(list);
      index += 1;
      continue;
    }
    if (char === ')') {
      if (stack.length > 1) stack.pop();
      index += 1;
      continue;
    }
    if (char === ';') {
      const newline = input.indexOf('\n', index);
      index = newline === -1 ? input.length : newline + 1;
      continue;
    }
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === '"') {
      let cursor = index + 1;
      let value = '';
      while (cursor < input.length) {
        const current = input[cursor];
        if (current === '\\') {
          value += input[cursor + 1] ?? '';
          cursor += 2;
          continue;
        }
        if (current === '"') break;
        value += current;
        cursor += 1;
      }
      stack[stack.length - 1].push(value);
      index = cursor + 1;
      continue;
    }
    let cursor = index;
    while (cursor < input.length && !/[\s()"]/.test(input[cursor])) cursor += 1;
    stack[stack.length - 1].push(input.slice(index, cursor));
    index = cursor;
  }
  return roots;
}

export function isList(node: SExpr): node is SExpr[] {
  return Array.isArray(node);
}

export function listHead(node: SExpr): string | null {
  return isList(node) && typeof node[0] === 'string' ? node[0] : null;
}

/** 根节点下 head 匹配的直接子列表。 */
export function childrenOf(node: SExpr, head: string): SExpr[][] {
  if (!isList(node)) return [];
  return node.filter((child): child is SExpr[] => isList(child) && listHead(child) === head);
}

export function childOf(node: SExpr, head: string): SExpr[] | null {
  if (!isList(node)) return null;
  for (const child of node) {
    if (isList(child) && listHead(child) === head) return child;
  }
  return null;
}

/** head 列表里第 index 个 atom（跳过嵌套列表）。 */
export function atomAt(node: SExpr, index: number): string | null {
  if (!isList(node)) return null;
  const atoms = node.filter((child): child is string => typeof child === 'string');
  return atoms[index] ?? null;
}

export function atomValue(node: SExpr | null, index: number): string | null {
  if (!node) return null;
  return atomAt(node, index);
}

/** 结构深处的列表遍历（用于 lib_symbols 里嵌套的 pin）。 */
export function walkLists(node: SExpr, visit: (list: SExpr[]) => void): void {
  if (!isList(node)) return;
  visit(node);
  for (const child of node) walkLists(child, visit);
}
