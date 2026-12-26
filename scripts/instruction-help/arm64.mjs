import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { explanation } from './arm64-summaries.mjs';

// First declaration per mnemonic, not a section heading or prose about a helper.
// Overloaded operations and operand-specific comments are handled in explanation().
function readComments(header) {
  const comments = new Map();
  const declaration = /((?:^  \/\/ [^\n]*\n)+)^  void ([a-z][a-z0-9]+)_?\(/gm;
  for (const [, block, name] of header.replaceAll('\r\n', '\n').matchAll(declaration)) {
    if (comments.has(name)) continue;
    const text = block.replaceAll('// ', '').trim().replace(/\s+/g, ' ').replace(/ \[Armv[\d.]+\]\.?$/, '.');
    comments.set(name, text.endsWith('.') ? text : `${text}.`);
  }
  return comments;
}

// Errata in the pinned AsmJit data. Change the source pattern *before* expansion
// so the reader still owns instruction widths, opcode values and field slices.
function correct(row) {
  const { inst, op } = row;
  if (inst.startsWith('cbz ')) row.op = op.replace('0110101|', '0110100|');
  if (inst === 'ret Xn') row.op = op.replace('11010100|', '11010110|');
  if (inst === 'dsb #barrier_op') {
    row.op = op.replace('|101|11111', '|100|11111');
    delete row.ext; // Ordinary DSB does not require FEAT_XS.
  }
  if (inst === 'ror Xd, Xn, #n') row.op = op.replace('|111|', '|110|');
  if (inst === 'ror Wd, Wn, #n') row.op = op.replace('|n:6|', '|0|n:5|');
  // MVN is ORN with the first source fixed to the zero register.
  if (inst.startsWith('mvn ') && op.startsWith('X0101010')) {
    row.op = `${inst.startsWith('mvn X') ? '1' : '0'}0101010|sop|1|Rn|n:6|11111|Rd`;
  }
  if (inst === 'mov Xd|SP, #log_imm') row.op = op.replace('|01|', '|0N|');
  if (/^(adds|subs|ands) |^and .*\{sop/.test(inst)) row.inst = inst.replace(/d\|W?SP,/, 'd,');
  // For single-register pre/post-index transfers imm9 is in bytes, not elements.
  if (/^(ldr|str)/.test(inst) && op.includes('offS:9')) row.inst = inst.replace(/#offS\*\d+/, '#offS');
}

function formFor(insn, { operands, arrangement }) {
  const fields = [];
  let variable = 0;
  for (const [name, field] of Object.entries(insn.fields)) {
    for (const { index, size, from } of field.values) {
      // Aliases such as CINC encode a complete source register twice. Unlike
      // split immediates these are two copies, not successive bits of a value.
      const copy = field.values.length > 1 && field.bits === size && from === size;
      fields.push([name, index, size, copy ? 0 : from]);
      variable |= (2 ** size - 1) << index;
    }
  }
  const extension = Object.keys(insn.ext).join(' ');
  return {
    syntax: `${insn.name} ${operands}`.trimEnd(),
    arrangement,
    pattern: insn.opcodeString.replaceAll(' ', ''),
    extension: extension || undefined,
    mask: ~variable >>> 0,
    value: insn.opcodeValue,
    fields,
  };
}

export function generate(root) {
  const db = join(root, 'asmjit/db');
  const aarch64 = createRequire(import.meta.url)(join(db, 'aarch64.js'));
  const source = JSON.parse(readFileSync(join(db, 'isa_aarch64.json'), 'utf8'));
  const comments = readComments(readFileSync(join(root, 'vixl/src/aarch64/assembler-aarch64.h'), 'utf8'));
  // Preserve the original register-list syntax: parsed operands include extra
  // implicit registers. ISA.query keeps source order within each expanded name.
  const signatures = new Map();
  for (const group of source.instructions) {
    for (const row of group.data) {
      correct(row);
      const { names, operands } = aarch64.Utils.splitInstructionSignature(row.inst);
      for (const name of names) {
        if (!signatures.has(name)) signatures.set(name, []);
        const arrangement = row.t && `${row.t.includes('.') ? 'ta.tb' : 't'} = ${row.t.replaceAll('~', '–')}`;
        signatures.get(name).push({ operands, op: row.op, arrangement });
      }
    }
  }
  const isa = new aarch64.ISA(source);
  const entries = {};
  for (const name of isa.instructionNames) {
    const key = name.replace('.<cond>', '.cond');
    const forms = isa.query(name);
    const syntax = signatures.get(name);
    if (forms.length !== syntax.length || entries[key]) throw Error(`Ambiguous A64 expansion: ${name}`);
    entries[key] = [];
    for (const [i, insn] of forms.entries()) {
      if (insn.opcodeString !== syntax[i].op) throw Error(`Mismatched A64 source: ${name}`);
      const summary = explanation(key, insn, comments.get(name));
      if (!summary) throw Error(`Missing A64 explanation: ${name}`);
      entries[key].push({ summary, forms: [formFor(insn, syntax[i])] });
    }
  }

  // Other AsmJit aliases (e.g. MOV) apply only to individual forms, so those
  // are indexed directly above, never redirected wholesale to one instruction.
  const aliases = {};
  for (const branch of ['b', 'bc']) {
    for (const suffix of 'eq ne cs hs cc lo mi pl vs vc hi ls ge lt gt le al nv <cond>'.split(' ')) {
      const name = `${branch}.${suffix}`;
      if (Object.hasOwn(aliases, name)) throw Error(`Duplicate A64 alias: ${name}`);
      aliases[name] = `${branch}.cond`;
    }
  }
  return { entries, aliases };
}
