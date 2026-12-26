import { test } from 'node:test';
import assert from 'node:assert/strict';
import { armEncoding, displayedBytes, instructionSummaries, lookupInstruction } from './instructionHelp';

test('mode flags, alternate forms and spelling aliases', async () => {
  assert.deepEqual((await lookupInstruction('X86', 'cdqe')).meanings, []);
  assert.ok((await lookupInstruction('X64', 'cdqe')).meanings.length);
  const jz = await lookupInstruction('X86', '  Jz ');
  assert.equal(jz.spelling, 'Jz');
  assert.ok(jz.meanings.length);
  assert.deepEqual(jz.meanings, (await lookupInstruction('X86', 'je')).meanings);
  assert.deepEqual((await lookupInstruction('X64', 'constructor')).meanings, []);
  const add = await lookupInstruction('X64', 'add');
  const patterns = add.meanings.flatMap(m => m.forms.map(f => f.pattern));
  assert.ok(patterns.some(pattern => /83 \/0 ib/.test(pattern)));
  assert.ok(patterns.some(pattern => /01 \/r/.test(pattern)));
});

test('semantic prefixes do not conflate string and scalar operations', async () => {
  assert.match((await lookupInstruction('X64', ' REP  MOVSB ')).prefix, /repeat/i);
  assert.match((await lookupInstruction('X86', 'lock add')).prefix, /atomic/i);
  const acquire = await lookupInstruction('X64', 'xacquire lock add');
  assert.match(acquire.prefix, /elide.*atomic/);
  assert.ok(acquire.meanings[0].forms.every(f => /^ADD m/.test(f.syntax)));
  assert.deepEqual((await lookupInstruction('X64', 'lock mov')).meanings, []);
  assert.match((await lookupInstruction('X64', 'bnd jmp')).prefix, /bounds/);
  const compared = await lookupInstruction('X64', 'cmpeqsd');
  assert.match(compared.meanings[0].forms[0].pattern, /C2 \/r 00$/);
  assert.ok(compared.meanings.every(m => m.forms.every(f => /CMPEQSD xmm/.test(f.syntax))));
  assert.match((await lookupInstruction('X86', 'repnz cmpsb')).prefix, /unequal/i);
  const ref = await lookupInstruction('X64', 'movsd');
  assert.equal(ref.prefix, '');
  const opcode = [{ offset: 1, size: 1, label: 'Opcode', detail: '', bits: [] }];
  const scalar = instructionSummaries(ref, [0xf2, 0x0f, 0x10, 0xa5], opcode);
  const string = instructionSummaries(ref, [0xf3, 0xa5], opcode);
  assert.match(scalar.join(), /scalar|double.precision|floating.point/i);
  assert.match(string.join(), /string|memory|\bSI\b/i);
  assert.notDeepEqual(scalar, string);
  assert.deepEqual((await lookupInstruction('X64', 'rep movsd')).meanings.map(m => m.summary), string);
});

test('A64 matches fixed bits in memory order and keeps alternative forms separate', async () => {
  const add = await lookupInstruction('Arm64', 'add');
  const layout = armEncoding(displayedBytes('20 04 00 91'), add)!;
  assert.equal(layout.word, 0x91000420);
  assert.ok(add.meanings.some(group => group.forms.some(f => f.arrangement === 't = 16B 8H 4S 2D')));
  assert.equal(layout.summaries.length, 1);
  assert.match(layout.summaries[0], /sum/);
  assert.deepEqual(layout.fields?.filter(f => f.high < 22).map(f => [f.high, f.low, f.value]), [[21, 10, 1], [9, 5, 1], [4, 0, 0]]);
  assert.ok(add.meanings.flatMap(m => m.forms).length > layout.candidates.length);
  assert.equal(armEncoding([0x91, 0, 4, 0x20], add)?.fields, null);
  assert.equal(armEncoding([0x20, 4, 0], add), null);
  const adr = armEncoding([0, 0, 0, 0x10], await lookupInstruction('Arm64', 'adr'))!;
  assert.ok(adr.fields?.some(f => f.low === 5 && f.from === 2));
  const branch = await lookupInstruction('Arm64', 'B.EQ');
  assert.match(branch.meanings.map(m => m.summary).join(), /condition|equal|if /i);
  assert.notDeepEqual(branch.meanings, (await lookupInstruction('Arm64', 'b')).meanings);
  assert.deepEqual((await lookupInstruction('Arm64', 'add.xyz')).meanings, []);
});

test('A64 conditional aliases, word rotation width and vector reversals', async () => {
  const cset = armEncoding([0xe0, 0x17, 0x9f, 0x1a], await lookupInstruction('Arm64', 'cset'))!;
  assert.match(cset.fields!.find(f => f.name === 'cond')!.condition!, /NE.*inverted.*EQ/);
  const ror = armEncoding([0x20, 0x04, 0x81, 0x13], await lookupInstruction('Arm64', 'ror'))!;
  assert.equal(ror.fields!.find(f => f.low === 10)?.high, 14);
  const rev = armEncoding([0x20, 0x08, 0xa0, 0x4e], await lookupInstruction('Arm64', 'rev64'))!;
  assert.match(rev.summaries.join(), /elements/);
});

test('ambiguous fixed-bit matches retain candidates but never guess a field layout', async () => {
  const ref = await lookupInstruction('Arm64', 'add');
  const bytes = [0x20, 4, 0, 0x91];
  const [form] = armEncoding(bytes, ref)!.candidates;
  const ambiguous = armEncoding(bytes, { ...ref, meanings: [{
    summary: 'Two possible operand layouts',
    forms: [form, { ...form, fields: form.fields!.map(([name, ...slice]) => [name === 'Rd' ? 'Rt' : name, ...slice]) }],
  }] })!;
  assert.equal(ambiguous.fields, null);
  assert.equal(ambiguous.word, 0x91000420);
  assert.equal(ambiguous.candidates.length, 2);
});
