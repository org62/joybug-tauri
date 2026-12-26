export type Architecture = 'X86' | 'X64' | 'Arm64';
export const architectureNames = { X86: 'x86', X64: 'x64', Arm64: 'ARM64' };

export interface EncodingSegment {
  offset: number;
  size: number;
  label: string;
  detail: string;
  bits: { byteOffset: number; high: number; low: number; label: string; detail: string }[];
}

type Field = [name: string, index: number, size: number, from: number];
interface Form {
  syntax: string;
  pattern: string;
  extension?: string;
  arrangement?: string;
  prefixes?: string[];
  modes?: number;
  mask?: number;
  value?: number;
  fields?: Field[];
}
interface Meaning { summary: string; forms: Form[] }
interface Catalog { entries: Record<string, Meaning[]>; aliases: Record<string, string> }
export interface Reference {
  spelling: string;
  key: string;
  prefix: string;
  meanings: Meaning[];
}

async function catalog(arch: Architecture): Promise<Catalog> {
  // The selected ISA is known only at lookup time. Vite serves JSON as JS modules.
  const family = arch === 'Arm64' ? 'arm64' : 'x86';
  return (await import(`../assets/instruction-help/${family}.json`)).default;
}

const prefixEffects: Record<string, string> = {
  lock: 'The memory read-modify-write is atomic.',
  xacquire: 'Hint that the processor may elide acquisition of the lock.',
  xrelease: 'Hint that the processor may end lock elision.',
  bnd: 'Preserve the bounds registers across this branch.',
  notrack: 'Suppress indirect branch tracking for this transfer.',
  rep: 'Repeat while the count is nonzero, decrementing it each time.',
  repe: 'Repeat while the count is nonzero, continuing only after an equal comparison.',
  repne: 'Repeat while the count is nonzero, continuing only after an unequal comparison.',
};

export async function lookupInstruction(arch: Architecture, mnemonic: string): Promise<Reference> {
  const spelling = mnemonic.trim().replace(/\s+/g, ' ');
  let key = spelling.toLowerCase();
  const prefixes: string[] = [];
  if (arch !== 'Arm64') {
    const words = key.split(' ');
    key = words.pop()!;
    for (const word of words) {
      if (/^rep(?:e|z)?$/.test(word)) prefixes.push(/^(cmps|scas)/.test(key) ? 'repe' : 'rep');
      else prefixes.push(word === 'repnz' ? 'repne' : word);
    }
  }
  const { entries, aliases } = await catalog(arch);
  if (Object.prototype.hasOwnProperty.call(aliases, key)) key = aliases[key];
  let meanings = Object.prototype.hasOwnProperty.call(entries, key) ? entries[key] : [];
  if (arch !== 'Arm64') {
    const mode = arch === 'X86' ? 1 : 2;
    const memoryOnly = prefixes.some(p => p === 'lock' || p === 'xacquire' || p === 'xrelease');
    meanings = meanings.flatMap(({ summary, forms }) => {
      const applicable = forms.filter(form => (form.modes! & mode) && prefixes.every(p => form.prefixes?.includes(p)));
      if (!applicable.length) return [];
      return [{ summary, forms: memoryOnly
        ? applicable.map(form => ({ ...form, syntax: form.syntax.replace('r/m', 'm') }))
        : applicable }];
    });
  }
  const prefix = meanings.length ? prefixes.map(p => prefixEffects[p]).join(' ') : '';
  return { spelling, key, prefix, meanings };
}

export function displayedBytes(bytes: string): number[] {
  return bytes.trim().split(/\s+/).map(byte => parseInt(byte, 16));
}

export interface ArmEncoding {
  word: number;
  fields: { name: string; low: number; high: number; from: number; value: number; condition?: string }[] | null;
  candidates: Form[];
  summaries: string[];
}

export function armEncoding(bytes: number[], reference: Reference): ArmEncoding | null {
  if (bytes.length !== 4) return null;
  const word = (bytes[0] | bytes[1] << 8 | bytes[2] << 16 | bytes[3] << 24) >>> 0;
  const summaries: string[] = [];
  const candidates = reference.meanings.flatMap(group => {
    const matches = group.forms.filter(form => ((word & form.mask!) >>> 0) === form.value);
    if (matches.length) summaries.push(group.summary);
    return matches;
  });
  const first = candidates[0]?.fields;
  // Equal fixed bits need not imply equal layouts (aliases and operand constraints).
  const agreed = first && candidates.every(form => form.fields!.length === first.length &&
    form.fields!.every((field, i) => field.every((v, j) => v === first[i][j])));
  const fields = agreed ? first.map(([name, index, size, from]) => {
    const value = (word >>> index) % 2 ** size;
    let condition;
    if (name === 'cond') {
      const codes = 'EQ NE CS CC MI PL VS VC HI LS GE LT GT LE AL NV'.split(' ');
      condition = codes[value];
      if (/^(csetm?|cinc|cinv|cneg)$/.test(reference.key)) {
        condition += ` (inverted for alias: ${codes[value ^ 1]})`;
      }
    }
    return { name, low: index, high: index + size - 1, from, value, condition };
  }) : null;
  return { word, fields, candidates, summaries };
}

/** A bare MOVSD/CMPSD has two meanings. In Follow use only the decoder's opcode,
 * never a byte inside a displacement, immediate or mandatory prefix. */
export function instructionSummaries(reference: Reference, bytes: number[], segments?: EncodingSegment[] | null) {
  const { key, meanings } = reference;
  if (meanings.length <= 1) return meanings.map(group => group.summary);
  if (key === 'movsd' || key === 'cmpsd') {
    const opcode = segments?.find(segment => /opcode/i.test(segment.label));
    if (!opcode) return [];
    const string = bytes[opcode.offset] === (key === 'movsd' ? 0xa5 : 0xa7);
    return meanings.filter(group => group.forms.some(form => (form.syntax.toLowerCase() === key) === string)).map(group => group.summary);
  }
  return meanings.map(group => group.summary);
}
