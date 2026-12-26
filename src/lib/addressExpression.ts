import type { UseTypes } from '@/hooks/useTypes';
import { parseAddress, sanitizeAddressInput } from './hexUtils';
import { enumLabel, renderValue, supportsScalar, toHex, type TypeLayout, type TypeRef } from './typeSystem';

export type RegisterContext = Record<string, string | undefined>;
export type SymbolResolver = (name: string) => Promise<bigint | null>;
export type ExpressionTypes = Pick<UseTypes, 'getType' | 'getTypeByIndex' | 'readMemory'>;
export interface ExpressionContext {
  registers?: RegisterContext;
  resolveSymbol?: SymbolResolver;
  types?: ExpressionTypes;
  pointerSize?: number;
  scope?: string;
}

const registers = new Set([
  'rax', 'rbx', 'rcx', 'rdx', 'rsi', 'rdi', 'rbp', 'rsp', 'rip',
  'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15', 'eflags',
  'eax', 'ebx', 'ecx', 'edx', 'esi', 'edi', 'ebp', 'esp', 'eip',
  ...Array.from({ length: 31 }, (_, i) => `x${i}`), 'sp', 'pc', 'cpsr',
]);

function memoize<A extends (string | number | undefined)[], T>(read: (...args: A) => Promise<T>) {
  const cache = new Map<string, Promise<T>>();
  return (...args: A) => {
    const key = JSON.stringify(args);
    let result = cache.get(key);
    if (!result) {
      result = read(...args);
      cache.set(key, result);
    }
    return result;
  };
}

/** Share in-flight work across one batch (including tree expansion), never across ticks. */
export function createExpressionPass(context: ExpressionContext): ExpressionContext {
  const { types, resolveSymbol } = context;
  return {
    ...context,
    resolveSymbol: resolveSymbol && memoize(resolveSymbol),
    types: types && {
      getType: memoize((name: string, base?: string) => base === undefined ? types.getType(name) : types.getType(name, base)),
      getTypeByIndex: memoize((base: string, index: number) => types.getTypeByIndex(base, index)),
      readMemory: memoize((address: string, size: number) => types.readMemory(address, size)),
    },
  };
}

type Binary = '+' | '-' | '*' | '/' | '%';
type Node =
  | { kind: 'atom'; text: string }
  | { kind: 'placement'; name: string; forced: boolean; base: Node }
  | { kind: 'member'; base: Node; op: '.' | '->'; name: string }
  | { kind: 'index'; base: Node; index: bigint }
  | { kind: 'unary'; op: '-' | '+' | '&'; operand: Node }
  | { kind: 'binary'; op: Binary; left: Node; right: Node };

interface Token { text: string; start: number; end: number; atom: boolean }

/** Dots, brackets, spaces and balanced demangled signatures belong to an atom.
 * Only a postfix after a group or arrow is split into member/index selectors. */
function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  const operators = '+-*/%';
  let i = 0;
  while (i < input.length) {
    if (/\s/.test(input[i])) { i++; continue; }
    const start = i;
    const atom = !operators.includes(input[i]) && !'()&'.includes(input[i]);
    if (atom) {
      let depth = 0;
      while (i < input.length) {
        const c = input[i];
        if (!depth && (c === ')' || operators.includes(c))) break;
        // Preserve template arguments, including pointers, in exact type names.
        if (!depth && c === '<' && input.indexOf('>', i) !== -1) {
          let level = 1;
          while (++i < input.length && level) {
            if (input[i] === '<') level++;
            if (input[i] === '>') level--;
          }
          continue;
        }
        if (c === '(') depth++;
        if (c === ')') depth--;
        i++;
      }
      if (depth) throw new Error('Missing closing parenthesis');
    } else {
      i += input.startsWith('->', i) ? 2 : 1;
    }
    const text = input.slice(start, i).trimEnd();
    tokens.push({ text, start, end: start + text.length, atom });
  }
  return tokens;
}

function parse(text: string): Node {
  const tokens = tokenize(sanitizeAddressInput(text));
  if (!tokens.length) throw new Error('Empty expression');
  let pos = 0;
  const peek = (): Token | undefined => tokens[pos];

  function sum(): Node {
    let left = product();
    while (peek()?.text === '+' || peek()?.text === '-') {
      const op = tokens[pos++].text as Binary;
      left = { kind: 'binary', op, left, right: product() };
    }
    return left;
  }

  function product(): Node {
    let left = unary();
    while (['*', '/', '%'].includes(peek()?.text ?? '')) {
      const op = tokens[pos++].text as Binary;
      left = { kind: 'binary', op, left, right: unary() };
    }
    return left;
  }

  function unary(): Node {
    const op = peek()?.text;
    if (op === '-' || op === '+' || op === '&') {
      pos++;
      return { kind: 'unary', op, operand: unary() };
    }
    const token = tokens[pos++];
    if (!token) throw new Error('Unexpected end of expression');
    let node: Node;
    if (token.text === '(') {
      node = sum();
      if (peek()?.text !== ')') throw new Error('Missing closing parenthesis');
      pos++;
    } else if (token.atom) {
      const star = peek();
      const atStart = pos === 1 || tokens[pos - 2].text === '(';
      const type = /^(?:(struct|class|union)\s+)?([\w$]+(?:<.*>)?(?:::[\w$]+(?:<.*>)?)*)$/.exec(token.text);
      if (type && atStart && star?.text === '*' && token.end === star.start && tokens[pos + 1]?.start > star.end) {
        pos++;
        node = { kind: 'placement', name: type[2], forced: !!type[1], base: unary() };
      } else {
        node = { kind: 'atom', text: token.text };
      }
    } else {
      throw new Error(`Unexpected operator: ${token.text}`);
    }
    while (peek()?.text === '->' || (peek()?.atom && /^(?:\.|\[)/.test(tokens[pos].text))) {
      const arrow = peek()?.text === '->';
      if (arrow) pos++;
      if (!peek()?.atom) throw new Error('Expected a member name');
      let path = (arrow ? '->' : '') + tokens[pos++].text;
      if (node.kind === 'placement') node.forced = true;
      while (path) {
        const member = /^(->|\.)\s*([\w$]+)/.exec(path);
        if (member) {
          node = { kind: 'member', op: member[1] as '.' | '->', name: member[2], base: node };
          path = path.slice(member[0].length).trimStart();
          continue;
        }
        const index = /^\[\s*(0x[\da-f]+|\d+)\s*\]/i.exec(path);
        if (!index) throw new Error(`Invalid member or array index: ${path}`);
        node = { kind: 'index', index: BigInt(index[1]), base: node };
        path = path.slice(index[0].length).trimStart();
      }
    }
    return node;
  }
  const node = sum();
  if (peek()) throw new Error(`Unexpected token: ${tokens[pos].text}`);
  return node;
}

export function expressionSyntaxError(text: string): string | null {
  try { parse(text); return null; } catch (error) { return error instanceof Error ? error.message : String(error); }
}

interface Location {
  kind: 'location';
  address: bigint;
  ref: TypeRef;
  moduleBase: string;
  bitPosition: number | null;
  bitLength: number | null;
}
interface Placement { kind: 'pointer'; address: bigint; layout: TypeLayout }
type Operand = bigint | Location | Placement;
export type ExpressionValue =
  | { kind: 'integer'; numeric: bigint; text: string }
  | (Placement & { text: string })
  | (Location & { numeric?: bigint; text: string });

export async function resolveLayout(types: ExpressionTypes, ref: TypeRef, moduleBase: string): Promise<TypeLayout> {
  const cls = ref.class;
  if (cls.kind !== 'udt' && cls.kind !== 'enum') throw new Error(`${ref.name} has no member layout`);
  const layout = moduleBase === '0x0' && cls.index === 0
    ? await types.getType(ref.name)
    : await types.getTypeByIndex(moduleBase, cls.index);
  if (!layout) throw new Error(`Type not found: ${ref.name}`);
  return layout;
}

function checked(value: bigint, context: ExpressionContext): bigint {
  if (value < 0n) throw new Error('Result is negative');
  if (value >= (1n << BigInt((context.pointerSize ?? 8) * 8))) throw new Error('Address overflow');
  return value;
}

const requiresSession = 'Typed expressions require a debug session.';
function provider(context: ExpressionContext) {
  if (!context.types) throw new Error(requiresSession);
  return context.types;
}

async function scalar(location: Location, context: ExpressionContext) {
  const { ref, address, bitLength, bitPosition } = location;
  if (!supportsScalar(ref)) throw new Error(`Unsupported type or size: ${ref.name} (${ref.size} bytes)`);
  const bytes = await provider(context).readMemory(toHex(address), ref.size);
  if (!bytes || bytes.length !== ref.size) throw new Error(`Short read at ${toHex(address)}: expected ${ref.size} bytes`);
  const value = renderValue(ref, bytes, 0, bitPosition, bitLength);
  if (value.text === '??') throw new Error(`Invalid field layout: ${ref.name}`);
  return value;
}

async function project(value: Operand, context: ExpressionContext): Promise<bigint> {
  if (typeof value === 'bigint') return value;
  if (value.kind === 'pointer' || value.ref.class.kind === 'udt' || value.ref.class.kind === 'array') return value.address;
  if (value.ref.class.kind === 'float' && supportsScalar(value.ref)) {
    throw new Error('Floating-point values are not addresses; use & for storage');
  }
  const { numeric } = await scalar(value, context);
  if (numeric == null) throw new Error('Expected an integer or pointer');
  return numeric;
}

async function evaluate(node: Node, context: ExpressionContext): Promise<Operand> {
  const number = async (n: Node) => project(await evaluate(n, context), context);
  switch (node.kind) {
    case 'atom': {
      const literal = parseAddress(node.text);
      if (literal != null) return literal;
      const key = node.text.toLowerCase();
      if (registers.has(key)) {
        const value = parseAddress(context.registers?.[key] ?? '');
        if (value == null) throw new Error(`Register unavailable: ${node.text}`);
        return value;
      }
      const value = await context.resolveSymbol?.(node.text);
      if (value == null) throw new Error(`Symbol not found: ${node.text}`);
      return value;
    }
    case 'placement': {
      // Only the completed postfix tells us whether e.g. ABC denotes a type.
      if (!node.forced && (registers.has(node.name.toLowerCase()) || parseAddress(node.name) !== null)) {
        return await number({ kind: 'atom', text: node.name }) * await number(node.base);
      }
      const layout = await context.types?.getType(node.name);
      if (layout && layout.name === node.name) {
        return { kind: 'pointer', layout, address: checked(await number(node.base), context) };
      }
      if (node.forced) throw new Error(context.types ? `Type not found: ${node.name}` : requiresSession);
      const factor = await context.resolveSymbol?.(node.name);
      if (factor == null) throw new Error(`Type or symbol not found: ${node.name}${context.types ? '' : `. ${requiresSession}`}`);
      return factor * await number(node.base);
    }
    case 'member': {
      const types = provider(context);
      const base = await evaluate(node.base, context);
      if (typeof base === 'bigint') throw new Error(`Expected typed operand for ${node.op}`);
      let address: bigint;
      let layout: TypeLayout;
      if (base.kind === 'pointer') {
        if (node.op !== '->') throw new Error('Use -> on a pointer');
        ({ address, layout } = base);
      } else {
        const cls = base.ref.class;
        if (node.op === '->' && cls.kind !== 'pointer') throw new Error('-> requires a pointer');
        if (node.op === '.' && cls.kind !== 'udt') throw new Error('. requires an inline aggregate');
        address = cls.kind === 'pointer' ? checked(await project(base, context), context) : base.address;
        if (!address) throw new Error('Null pointer dereference');
        layout = await resolveLayout(types, cls.kind === 'pointer' ? cls.pointee : base.ref, base.moduleBase);
      }
      if (!address) throw new Error('Null pointer dereference');
      const m = layout.members.find(field => field.name === node.name);
      if (!m) throw new Error(`Member not found: ${layout.name}.${node.name}`);
      if (!Number.isSafeInteger(m.offset) || m.offset < 0 || m.offset >= layout.size || m.offset + m.type_ref.size > layout.size) {
        throw new Error(`Invalid member offset: ${layout.name}.${node.name}`);
      }
      address = checked(address + BigInt(m.offset), context);
      if (m.type_ref.size > 0) checked(address + BigInt(m.type_ref.size - 1), context);
      return { kind: 'location', address, ref: m.type_ref, moduleBase: m.module_base ?? layout.module_base,
        bitPosition: m.bit_position, bitLength: m.bit_length };
    }
    case 'index': {
      const base = await evaluate(node.base, context);
      if (typeof base === 'bigint' || base.kind !== 'location' || base.ref.class.kind !== 'array') throw new Error('Index requires a fixed array');
      const { element, count } = base.ref.class;
      if (node.index >= BigInt(count)) throw new Error(`Array index ${node.index} out of bounds (${count})`);
      if (element.size <= 0 || element.size * count !== base.ref.size) throw new Error('Invalid array stride');
      return { ...base, ref: element, address: checked(base.address + node.index * BigInt(element.size), context) };
    }
    case 'unary': {
      if (node.op !== '&') return node.op === '-' ? -(await number(node.operand)) : number(node.operand);
      const value = await evaluate(node.operand, context);
      if (typeof value === 'bigint' || value.kind !== 'location') throw new Error('& requires an addressable member');
      if (value.bitLength != null) throw new Error('Cannot take the address of a bitfield');
      return value.address;
    }
    case 'binary': {
      const left = await number(node.left);
      const right = await number(node.right);
      switch (node.op) {
        case '+': return left + right;
        case '-': return left - right;
        case '*': return left * right;
        case '/':
        case '%':
          if (right === 0n) throw new Error('Division by zero');
          return node.op === '/' ? left / right : left % right;
      }
    }
  }
}

/** Bookmark projection. Scalar reads are delayed until the last selector is known. */
export async function evaluateExpression(text: string, context: ExpressionContext): Promise<ExpressionValue> {
  const value = await evaluate(parse(text), context);
  if (typeof value === 'bigint') return { kind: 'integer', numeric: value, text: value < 0n ? String(value) : `${value} (${toHex(value)})` };
  if (value.kind === 'pointer') return { ...value, text: toHex(value.address) };
  const { ref } = value;
  if (ref.class.kind === 'udt' || ref.class.kind === 'array') return { ...value, text: toHex(value.address) };
  const rendered = await scalar(value, context);
  if (ref.class.kind === 'enum' && rendered.numeric != null) {
    const layout = await resolveLayout(provider(context), ref, value.moduleBase);
    const label = enumLabel(layout.enum_values, rendered.numeric, value.bitLength ?? ref.size * 8);
    if (label) rendered.text += ` (${label})`;
  }
  return { ...value, ...rendered };
}

export async function parseAddressExpression(text: string, context: ExpressionContext): Promise<{ address: bigint | null; error?: string }> {
  try {
    const pass = createExpressionPass(context);
    return { address: checked(await project(await evaluate(parse(text), pass), pass), pass) };
  } catch (error) {
    return { address: null, error: error instanceof Error ? error.message : String(error) };
  }
}
