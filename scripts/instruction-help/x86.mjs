import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { conditions, strings, summaries } from './x86-summaries.mjs';
import { vectorSummary } from './x86-vector.mjs';

// The pinned XMLs use one self-contained opening tag per instruction, with
// no entities in its attributes. Reject format drift rather than ingest markup.
function readTitles(root) {
  const titles = new Map();
  for (const file of ['k1om', 'x86', 'x86_64']) {
    const xml = readFileSync(join(root, 'Opcodes/opcodes', `${file}.xml`), 'utf8');
    for (const [tag] of xml.matchAll(/<Instruction\b[^>]*>/g)) {
      const match = /^<Instruction name="([^"]+)" summary="([^"&]+)">$/.exec(tag);
      if (!match) throw Error(`Unexpected ${file} instruction: ${tag}`);
      const [, name, title] = match;
      titles.set(name, title.trim().replace(/(?<!^)\b[A-Z][a-z]+\b/g, word => word.toLowerCase()) + '.');
    }
  }
  return titles;
}

function spellingAliases() {
  const aliases = {};
  function add(from, to) {
    if (Object.hasOwn(aliases, from)) throw Error(`Duplicate alias: ${from}`);
    aliases[from] = to;
  }
  for (const [suffix, , ...alternates] of conditions) {
    for (const prefix of ['j', 'cmov', 'set']) {
      for (const alternate of alternates) add(prefix + alternate, prefix + suffix);
    }
  }
  for (const [alias, key] of [
    ['loopz', 'loope'], ['loopnz', 'loopne'], ['xlat', 'xlatb'], ['fwait', 'wait'], ['sal', 'shl'],
    ['retn', 'ret'], ['icebp', 'int1'], ['int01', 'int1'], ['int03', 'int3'],
    ['pushaw', 'pusha'], ['pushal', 'pushad'], ['popaw', 'popa'], ['popal', 'popad'],
    ['pushfw', 'pushf'], ['popfw', 'popf'], ['iretw', 'iret'], ['iretl', 'iretd'],
    ['cbtw', 'cbw'], ['cwtl', 'cwde'], ['cltq', 'cdqe'], ['cwtd', 'cwd'],
    ['cltd', 'cdq'], ['cqto', 'cqo'],
  ]) add(alias, key);
  return aliases;
}

// Capstone folds the predicate byte into the mnemonic. SSE only defines the
// first eight predicates; AVX extends it to five bits (including NaN behavior).
const predicates = [
  'eq', 'lt', 'le', 'unord', 'neq', 'nlt', 'nle', 'ord',
  'eq_uq', 'nge', 'ngt', 'false', 'neq_oq', 'ge', 'gt', 'true',
  'eq_os', 'lt_oq', 'le_oq', 'unord_s', 'neq_us', 'nlt_uq', 'nle_uq', 'ord_s',
  'eq_us', 'nge_uq', 'ngt_uq', 'false_os', 'neq_os', 'ge_oq', 'gt_oq', 'true_us',
];

function addComparisons(entries) {
  for (const stem of ['cmp', 'vcmp']) {
    for (const type of ['sd', 'ss', 'pd', 'ps']) {
      const groups = entries[stem + type];
      const forms = groups.flatMap(group => group.forms.filter(form => form.syntax.endsWith(', imm8')));
      for (const [value, predicate] of predicates.entries()) {
        if (stem === 'cmp' && value >= 8) break;
        const key = stem + predicate + type;
        if (Object.hasOwn(entries, key)) throw Error(`Ambiguous compare alias: ${key}`);
        const byte = value.toString(16).toUpperCase().padStart(2, '0');
        entries[key] = [{
          summary: `Compare ${type[0] === 's' ? 'scalar' : 'packed'} ${type[1] === 'd' ? 'double' : 'single'}-precision values using predicate ${predicate.toUpperCase()} and return a mask.`,
          forms: forms.map(f => ({
            ...f, syntax: f.syntax.replace(/^\S+/, key.toUpperCase()).replace(/, imm8$/, ''),
            pattern: f.pattern.replace(/ ib$/, ` ${byte}`),
          })),
        }];
      }
    }
  }
}

export function generate(root) {
  const titles = readTitles(root);
  const entries = {};
  const opcodes = readFileSync(join(root, 'iced/src/UnitTests/Intel/Encoder/OpCodeInfos.txt'), 'utf8');
  for (const line of opcodes.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const columns = line.split(',').map(s => s.trim());
    if (columns.length !== 11) throw Error(`Unexpected iced row: ${line}`);
    const [code, mnemonic, , , , , , , pattern, display, flags] = columns;
    const options = flags.split(' ');
    const modes = (options.includes('32') ? 1 : 0) | (options.includes('64') ? 2 : 0);
    if (options.includes('no-instr')) continue;
    if (!modes && !options.includes('16')) throw Error(`Missing execution mode: ${code}`);
    if (!modes) continue;
    const spelling = mnemonic.toUpperCase();
    const syntax = display.replaceAll('|', ',');
    if (syntax.split(' ', 1)[0] !== spelling) throw Error(`Mnemonic mismatch: ${code}`);
    // SAL and SHL are synonyms. Keep both /4 and /6 with iced's original syntax.
    const name = spelling === 'SAL' ? 'SHL' : spelling;
    // The implicit string MOVSD and CMPSD have no explicit operands. Their
    // identically spelled SSE instructions have XMM operands and different effects.
    const summary = (syntax === name ? strings[name] : undefined) ?? summaries[name]
      ?? vectorSummary(name) ?? titles.get(name);
    if (!summary) throw Error(`Missing explanation for ${code}`);
    const key = name.toLowerCase();
    const groups = entries[key] ??= [];
    let group = groups.find(g => g.summary === summary);
    if (!group) {
      group = { summary, forms: [] };
      groups.push(group);
    }
    const prefixes = options.filter(flag => /^(lock|xacquire|xrelease|bnd|notrack|rep|repe|repne)$/.test(flag));
    group.forms.push({ syntax, pattern, modes, prefixes: prefixes.length ? prefixes : undefined });
  }

  // These spellings in Intel-syntax listings denote subsets, not general
  // aliases: for example MOVABS must not bring 32-bit-only MOV forms with it.
  function subset(key, base, select, modes = 3) {
    if (Object.hasOwn(entries, key)) throw Error(`Ambiguous spelling: ${key}`);
    entries[key] = entries[base].flatMap(({ summary, forms }) => {
      const selected = forms.filter(form => (form.modes & modes) && select(form));
      if (!selected.length) return [];
      return [{ summary, forms: modes === 3 ? selected : selected.map(form => ({ ...form, modes: form.modes & modes })) }];
    });
  }
  subset('movabs', 'mov', f => /moffs|imm64/.test(f.syntax), 2);
  subset('movslq', 'movsxd', f => f.pattern.startsWith('o64 '));
  subset('lcall', 'call', f => f.syntax.includes(':'));
  subset('ljmp', 'jmp', f => f.syntax.includes(':'));
  subset('retfq', 'retf', f => f.pattern.startsWith('o64 '));
  subset('retq', 'ret', f => f.pattern.startsWith('o64 '));
  addComparisons(entries);
  return { entries, aliases: spellingAliases() };
}
