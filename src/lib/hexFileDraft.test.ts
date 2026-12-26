import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hexWriteRanges, SparseHexDraft, type HexDraftByte } from './hexFileDraft';

test('a failed write keeps the failed and later ranges and edits made during earlier writes', async () => {
  const high = 0x100000000n;
  const draft: SparseHexDraft = new SparseHexDraft({
    canEdit: () => true,
    isWriting: () => false,
    notify() {},
    apply: () => draft.writeRanges(async (offset, data) => {
      writes.push([offset, data]);
      if (offset === high) throw new Error('write failed');
      // A fresh edit to a byte being written must survive its acknowledgement.
      draft.stage(new Map([[2n, 22], [3n, 3]]));
    }),
  });
  const writes: [bigint, number[]][] = [];
  draft.stage(new Map([[high + 5n, 5], [2n, 2], [high, 4], [3n, 3], [1n, 1]]));
  const before = draft.getSnapshot();
  const revision = draft.getWriteRevision();
  await assert.rejects(draft.apply(), /write failed/);
  assert.deepEqual(writes, [[1n, [1, 2, 3]], [high, [4]]]);
  assert.equal(before.get(2n)?.value, 2);
  assert.notEqual(draft.getWriteRevision(), revision);
  const retried: [bigint, number[]][] = [];
  await draft.writeRanges(async (offset, data) => { retried.push([offset, data]); });
  assert.deepEqual(retried, [[2n, [22, 3]], [high, [4]], [high + 5n, [5]]]);
  assert.equal(draft.dirty, false);
});

test('contiguous edits crossing the IPC size limit resume at the next absolute offset', () => {
  const start = 0x20000000000001n;
  const size = 64 * 1024;
  const edits = new Map<bigint, HexDraftByte>();
  for (let i = 0; i <= size; i++) edits.set(start + BigInt(i), { value: i % 251 });
  const [first, last] = hexWriteRanges(edits);
  assert.equal(first.offset, start);
  assert.equal(first.data.length, size);
  assert.equal(first.data[size - 1], (size - 1) % 251);
  assert.deepEqual(last, { offset: start + BigInt(size), data: [size % 251] });
});
