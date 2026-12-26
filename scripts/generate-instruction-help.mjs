// Maintainer only: node scripts/generate-instruction-help.mjs <directory containing the checkouts below> [x86|arm64]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const [, , directory, family] = process.argv;
if (!directory || (family && !['x86', 'arm64'].includes(family))) throw Error('Expected checkout directory and optional x86 or arm64');
const root = resolve(directory);
const out = new URL('../src/assets/instruction-help/', import.meta.url);
const sources = {
  x86: [
    ['icedland/iced', 'v1.21.0', 'iced/LICENSE.txt'],
    ['Maratyszcza/Opcodes', 'b606dded8508b3f0e2deb2a663ceda8467f2566d', 'Opcodes/LICENSE'],
  ],
  arm64: [
    ['asmjit/asmjit', 'c5e044a02494a0f01c2399940b7cd50e59880d67', 'asmjit/db/LICENSE.md'],
    ['Linaro/vixl', '59921852720418d0c27d443167af0df387f78f4e', 'vixl/LICENCE'],
  ],
};
mkdirSync(out, { recursive: true });
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
function check(form, arm) {
  if (!form.syntax?.trim() || !form.pattern?.trim()) throw Error('Missing syntax or pattern');
  if (!arm) {
    if (![1, 2, 3].includes(form.modes)) throw Error(`Missing mode: ${form.syntax}`);
    return;
  }
  let variable = 0;
  for (const [name, index, size, from] of form.fields) {
    if (!name || ![index, size, from].every(Number.isInteger) || index < 0 || from < 0 || size < 1 || index + size > 32 || from + size > 32) throw Error(`Bad field: ${form.syntax} ${name}`);
    const bits = (2 ** size - 1) << index;
    if (bits & variable) throw Error(`Overlapping fields: ${form.syntax}`);
    variable |= bits;
  }
  if ((~variable >>> 0) !== form.mask || (form.value & form.mask) >>> 0 !== form.value) throw Error(`Invalid fixed bits: ${form.syntax}`);
  form.fields.sort((a, b) => b[1] - a[1]);
}

for (const name of family ? [family] : ['x86', 'arm64']) {
  const { generate } = await import(`./instruction-help/${name}.mjs`);
  const { entries, aliases } = await generate(root);
  const normalized = {};
  let count = 0;
  for (const key of Object.keys(entries).sort()) {
    if (!key || key !== key.toLowerCase().trim() || !entries[key].length) throw Error(`Bad mnemonic: ${key}`);
    const groups = new Map();
    for (const { summary, forms } of entries[key]) {
      if (!summary?.trim() || !forms.length) throw Error(`Missing explanation or forms: ${key}`);
      if (!groups.has(summary)) groups.set(summary, new Map());
      for (const form of forms) {
        check(form, name === 'arm64');
        groups.get(summary).set(JSON.stringify(form), form);
      }
    }
    normalized[key] = [...groups.keys()].sort().map(summary => {
      const forms = [...groups.get(summary).values()].sort((a, b) => (a.modes ?? 0) - (b.modes ?? 0) || compare(a.syntax, b.syntax) || compare(a.pattern, b.pattern) || compare(a.extension, b.extension));
      count += forms.length;
      return { summary, forms };
    });
  }
  const sortedAliases = {};
  for (const key of Object.keys(aliases).sort()) {
    if (Object.hasOwn(entries, key) || !Object.hasOwn(entries, aliases[key])) throw Error(`Ambiguous or missing alias ${key} -> ${aliases[key]}`);
    sortedAliases[key] = aliases[key];
  }
  writeFileSync(new URL(`${name}.json`, out), JSON.stringify({ entries: normalized, aliases: sortedAliases }) + '\n');
  const notices = sources[name].map(([repo, rev, license]) =>
    `Modified extract of https://github.com/${repo}/tree/${rev}\n\n${readFileSync(resolve(root, license), 'utf8').replaceAll('\r\n', '\n').trim()}`);
  writeFileSync(new URL(`${name}.txt`, out), notices.join('\n\n') + '\n');
  console.log(`${name}: ${Object.keys(entries).length} mnemonics, ${count} forms`);
}
