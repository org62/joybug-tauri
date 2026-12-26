import assert from "node:assert/strict";
import test from "node:test";
import type { ExpressionTypes } from "../src/lib/addressExpression";
import { loadTypedTree } from "../src/lib/typedTree";
import type { TypeLayout, TypeRef } from "../src/lib/typeSystem";

const int: TypeRef = { name: "int", size: 4, class: { kind: "int" } };
function array(element: TypeRef, count: number): TypeRef {
  return { name: `${element.name}[${count}]`, size: element.size * count, class: { kind: "array", count, element } };
}

const types: ExpressionTypes = {
  getType: async () => null,
  getTypeByIndex: async () => null,
  readMemory: async (_address, size) => {
    const bytes = new Uint8Array(size);
    const data = new DataView(bytes.buffer);
    for (let i = 0; i < size; i += 4) data.setInt32(i, -i, true);
    return bytes;
  },
};

test("multidimensional scalar arrays use the row stride and a single display cap", async () => {
  const matrix = array(array(int, 9), 10);
  const tree = await loadTypedTree(types, matrix, "0x0", 0x1000n, new Set());
  assert.equal(tree.truncated, true);
  assert.equal(tree.rows.length, 64);
  assert.equal(tree.rows[63].member.name, "[7][0]");
  assert.equal(tree.rows[63].value.numeric, -252n);
  assert.equal(tree.bytes?.length, 64 * 4);
  await assert.rejects(loadTypedTree(types, { ...matrix, size: 40 }, "0x0", 0x1000n, new Set()), /stride/);
  await assert.rejects(loadTypedTree(types, matrix, "0x0", 0xfffffff0n, new Set(), undefined, 4), /range/);
});

test("an inline array shows the current parent snapshot even when its address isn't separately readable", async () => {
  const layout: TypeLayout = {
    name: "Packet", kind: "struct", size: 12, source: "custom", index: 0, module_base: "0x0", enum_values: [],
    members: [{ name: "body", offset: 4, type_ref: array(int, 2), module_base: null, bit_position: null, bit_length: null }],
  };
  const ref: TypeRef = { name: layout.name, size: layout.size, class: { kind: "udt", index: 0 } };
  const provider: ExpressionTypes = {
    ...types,
    readMemory: async (address, size) => BigInt(address) === 0x1000n ? types.readMemory(address, size) : null,
  };
  const closed = await loadTypedTree(provider, ref, "0x0", 0x1000n, new Set(), layout);
  assert.equal(closed.rows[0].child, undefined);
  const open = await loadTypedTree(provider, ref, "0x0", 0x1000n, new Set([closed.rows[0].path]), layout);
  assert.equal(open.rows[0].child?.address, 0x1004n);
  assert.equal(open.rows[0].child?.rows[1].value.numeric, -8n);
});

test("a short overlay still shows complete fields and never pads a partial scalar", async () => {
  const data: ExpressionTypes = {
    ...types,
    readMemory: async (address) => BigInt(address) === 0x1000n
      ? Uint8Array.of(1, 0, 0, 0, 2, 0) : BigInt(address) === 0x1008n ? Uint8Array.of(3, 0, 0, 0) : null,
  };
  const tree = await loadTypedTree(data, array(int, 3), "0x0", 0x1000n, new Set());
  assert.deepEqual(tree.rows.map(r => r.value.text), ["1 (0x1)", "??", "3 (0x3)"]);
});
