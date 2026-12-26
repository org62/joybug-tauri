import assert from 'node:assert/strict';
import test from 'node:test';
import { createExpressionPass, evaluateExpression, expressionSyntaxError, parseAddressExpression, type ExpressionContext } from '../src/lib/addressExpression';
import { enumLabel, renderValue, type TypeLayout, type TypeMember, type TypeRef } from '../src/lib/typeSystem';

const int: TypeRef = { name: 'int', size: 4, class: { kind: 'int' } };
const point: TypeRef = { name: 'Point', size: 8, class: { kind: 'udt', index: 2 } };
const shape: TypeRef = { name: 'Shape', size: 112, class: { kind: 'udt', index: 1 } };
const field = (name: string, offset: number, type_ref: TypeRef): TypeMember =>
  ({ name, offset, type_ref, bit_length: null, bit_position: null, module_base: null });

function fixture(pointerSize = 8) {
  const reads: [bigint, number][] = [];
  const names: string[] = [];
  const pointer: TypeRef = { name: 'Shape*', size: pointerSize, class: { kind: 'pointer', pointee: shape } };
  const layout: TypeLayout = {
    name: 'Shape', index: 1, kind: 'struct', source: 'pdb', size: shape.size, module_base: '0xABC', enum_values: [],
    members: [field('origin', 0, point), field('next', 8, pointer),
      { ...field('flags', 16, int), bit_length: 3, bit_position: 1 },
      { ...field('small', 16, { ...int, class: { kind: 'uint' } }), bit_length: 2, bit_position: 2 },
      field('scale', 20, { name: 'float', size: 4, class: { kind: 'float' } }),
      field('large', 24, { name: 'u64', size: 8, class: { kind: 'uint' } }),
      field('items', 32, { name: 'int[12]', size: 48, class: { kind: 'array', element: int, count: 12 } }),
      field('color', 80, { name: 'Color', size: 4, class: { kind: 'enum', index: 3 } }),
      field('weight', 88, { name: 'double', size: 8, class: { kind: 'float' } }),
      field('bad', 96, { name: 'invalid', size: 3, class: { kind: 'float' } }),
      field('opaque', 100, { name: 'opaque', size: 4, class: { kind: 'unknown' } }),
      field('broken', 104, { name: 'broken', size: 4, class: { kind: 'array', element: int, count: 2 } }),
    ],
  };
  const data = new DataView(new ArrayBuffer(512));
  data.setInt32(0, -7, true);
  data.setInt32(4, 2, true);
  data.setUint32(8, 0x1100, true);
  data.setUint32(16, 12, true);
  data.setFloat32(20, 1.5, true);
  data.setBigUint64(24, 0xf000000000000001n, true);
  data.setInt32(72, 44, true);
  data.setInt32(80, -1, true);
  data.setFloat64(88, -2.25, true);
  data.setInt32(260, 19, true);
  const ctx: ExpressionContext = {
    pointerSize, registers: { rax: 'FF0' },
    resolveSymbol: async name => name === 'hello_c!g_shape' ? 0x1000n : name === 'factor' ? 3n : null,
    types: {
      async getType(name) {
        names.push(name);
        return ['Shape', 'ns::Shape', 'ABC', 'rax', 'ns::Box<int>', 'ns::Box<int *>'].includes(name) ? { ...layout, name } : null;
      },
      async getTypeByIndex(base, index) {
        assert.equal(base, layout.module_base);
        if (index === 1) return layout;
        if (index === 2) return { ...layout, ...point, index, members: [field('x', 0, int), field('y', 4, int)] };
        if (index === 3) return { ...layout, name: 'Color', kind: 'enum', enum_values: [{ name: 'LAST', value: -1 }] };
        return null;
      },
      async readMemory(address, size) {
        reads.push([BigInt(address), size]);
        const start = Number(BigInt(address) - 0x1000n);
        return new Uint8Array(data.buffer).subarray(start, start + size);
      },
    },
  };
  return { data, ctx, reads, names, layout };
}

const root = '(Shape* hello_c!g_shape)';

test('placement, member address and inline aggregates are lazy; scalar projection reads just the field', async () => {
  const { ctx, reads, names } = fixture();
  const pass = createExpressionPass(ctx);
  const pointer = await evaluateExpression('Shape* hello_c!g_shape', pass);
  assert.equal(pointer.kind, 'pointer');
  assert.equal(pointer.text, '0x1000');
  assert.deepEqual(await parseAddressExpression(`&${root}->origin.y+8`, pass), { address: 0x100cn });
  assert.deepEqual(await parseAddressExpression(`${root}->origin`, pass), { address: 0x1000n });
  assert.deepEqual(reads, []);
  const y = await evaluateExpression(`${root}->origin.y`, pass);
  assert.equal(y.kind, 'location');
  assert.equal(y.address, 0x1004n);
  assert.equal(y.numeric, 2n);
  assert.deepEqual(await parseAddressExpression(`${root}->origin.y*3`, pass), { address: 6n });
  assert.deepEqual(reads, [[0x1004n, 4]]);
  assert.deepEqual(names, ['Shape']);
});

for (const width of [4, 8]) {
  test(`${width}-byte pointer chains, null and short reads`, async () => {
    const { ctx, reads, data } = fixture(width);
    const path = `${root}->next`;
    assert.equal((await parseAddressExpression(`&${path}`, ctx)).address, 0x1008n);
    assert.deepEqual(reads, []);
    assert.equal((await parseAddressExpression(`${path}->origin.y`, ctx)).address, 19n);
    assert.deepEqual(reads, [[0x1008n, width], [0x1104n, 4]]);
    assert.equal((await parseAddressExpression(path, ctx)).address, 0x1100n);
    data.setUint32(8, 0, true);
    assert.equal((await evaluateExpression(path, ctx)).text, '0x0');
    assert.match((await parseAddressExpression(`${path}->origin`, ctx)).error!, /Null/);
    ctx.types!.readMemory = async () => new Uint8Array(width - 1);
    assert.match((await parseAddressExpression(path, ctx)).error!, /Short read/);
    assert.match((await parseAddressExpression(`${path}->origin`, ctx)).error!, /Short read/);
  });
}

test('layout widths, floats, enum bits, signed and unsigned fields', async () => {
  const { ctx } = fixture();
  assert.equal((await evaluateExpression(`${root}->large`, ctx)).text, '17293822569102704641 (0xF000000000000001)');
  assert.equal((await parseAddressExpression(`${root}->large`, ctx)).address, 0xf000000000000001n);
  assert.equal((await evaluateExpression(`${root}->origin.x`, ctx)).text, '-7 (0xFFFFFFF9)');
  assert.equal((await evaluateExpression('(Shape* (rax+0x10))->flags', ctx)).text, '-2 (0x6)');
  assert.equal((await parseAddressExpression(`${root}->small`, ctx)).address, 3n);
  assert.equal((await evaluateExpression(`${root}->color`, ctx)).text, '0xFFFFFFFF (LAST)');
  assert.equal(enumLabel([{ name: 'Five', value: 5 }, { name: 'One', value: 1 }], 1n, 2), 'One');
  assert.equal((await evaluateExpression(`${root}->scale`, ctx)).text, '1.5');
  assert.equal((await evaluateExpression(`${root}->weight`, ctx)).text, '-2.25');
  assert.equal((await parseAddressExpression(`&${root}->scale`, ctx)).address, 0x1014n);
  assert.equal(renderValue(int, new Uint8Array(3), 0, null, null).text, '??');
  assert.equal(renderValue(int, new Uint8Array(4), 0, 31, 2).text, '??');
  const wide = fixture();
  wide.layout.members.push(field('state', 24, { name: 'Enum64', size: 8, class: { kind: 'enum', index: 9 } }));
  wide.data.setBigUint64(24, 2n ** 53n, true);
  wide.ctx.types!.getTypeByIndex = async () => ({ ...wide.layout, enum_values: [{ name: 'rounded', value: Number(2n ** 53n + 1n) }] });
  assert.equal((await evaluateExpression(`${root}->state`, wide.ctx)).text, '0x20000000000000');
});

test('checked decimal or hex indexing and operator diagnostics', async () => {
  const { ctx } = fixture();
  for (const index of ['10', '0xa']) assert.equal((await parseAddressExpression(`${root}->items[${index}]`, ctx)).address, 44n);
  for (const [text, message] of [
    [`${root}->items[12]`, /bounds/], [`${root}->broken[1]`, /stride/], [`${root}->items[-1]`, /index/],
    [`${root}->origin.Y`, /Member not found/], ['(Missing* 123)->a', /Type not found/], ['Missing* 123', /Type or symbol/],
    [`${root}->origin->y`, /pointer/], [`${root}.origin`, /Use ->/], [`&${root}->small`, /bitfield/],
    [`${root}->scale`, /Floating/], [`${root}->flags`, /negative/], [`${root}->bad`, /Unsupported/],
    [`${root}->opaque`, /Unsupported/], ['(Shape* 0)->origin', /Null/], ['&123', /addressable/],
    ['FFFFFFFFFFFFFFFF+1', /overflow/], ['(Shape* FFFFFFFFFFFFFFFF)->origin', /overflow/], ['1/0', /Division by zero/],
  ] as const) assert.match((await parseAddressExpression(text, ctx)).error!, message, text);
  assert.match((await parseAddressExpression('100000000', fixture(4).ctx)).error!, /overflow/);
  assert.equal(expressionSyntaxError('(Missing* sym)->field'), null);
  assert.match(expressionSyntaxError(`${root}->`)!, /member/);
});

test('placement disambiguation preserves register, symbol and demangled arithmetic offline', async () => {
  const { ctx, names } = fixture();
  for (const [expr, expected] of [['rax*10', 0xff00n], ['rax * 8', 0x7f80n], ['rax* 8', 0x7f80n], ['ABC* 2', 0x1578n],
    ['factor * 8', 24n], ['factor*8', 24n], ['-(2-8)*2', 12n]] as const) {
    assert.deepEqual(await parseAddressExpression(expr, ctx), { address: expected });
  }
  assert.deepEqual(names, []);
  assert.equal((await parseAddressExpression('factor* 8', ctx)).address, 24n);
  for (const name of ['struct ABC', 'class rax', 'union Shape', 'ns::Shape', 'ABC', 'rax', 'ns::Box<int>', 'struct ns::Box<int *>']) {
    assert.equal((await parseAddressExpression(`(${name}* 1000)->origin.y`, ctx)).address, 2n);
  }
  const symbols = ['mod!foo(void *)', 'mod.dll!name[1]', 'mod!Widget::operator&(Widget const&)'];
  const offline = { resolveSymbol: async (s: string) => symbols.includes(s) ? 32n : null };
  for (const symbol of symbols) assert.equal((await parseAddressExpression(`${symbol}+0x10`, offline)).address, 48n);
  assert.equal((await parseAddressExpression(`${root}->origin.y`, offline)).error, 'Typed expressions require a debug session.');
});
