import assert from 'node:assert/strict';
import test from 'node:test';
import { copyRange, selectionRange, visibleSelection, windowOffset } from './hexSelection';

const high = 0x100000020n;
const low = 0x20n;

test('copy limit applies to actual reads, including row padding but not beyond EOF', () => {
  const anchor = high + 1n;
  const focus = high + 0x100000n;
  assert.equal(copyRange({ anchor: low, focus: high }, false), null);
  assert.equal(copyRange({ anchor, focus }, false)?.size, 0x100000);
  assert.equal(copyRange({ anchor, focus }, true), null);
  assert.deepEqual(copyRange({ anchor: high + 17n, focus: anchor }, true, high + 18n), {
    from: high, until: high + 18n, size: 18, count: 17n,
  });
});

test('both directions include both bytes across the 32-bit boundary', () => {
  for (const selection of [{ anchor: low, focus: high }, { anchor: high, focus: low }]) {
    assert.deepEqual(selectionRange(selection), { start: low, end: high, count: 4294967297n });
    assert.deepEqual(visibleSelection(selection, 0n, 64), { start: 32, end: 63 });
    assert.deepEqual(visibleSelection(selection, 0x100000000n, 64), { start: 0, end: 32 });
    assert.deepEqual(visibleSelection(selection, 4096n, 4096), { start: 0, end: 4095 });
    assert.equal(visibleSelection(selection, 0n, 32), null);
    assert.equal(visibleSelection(selection, high + 1n, 32), null);
    assert.equal(visibleSelection(selection, high, 0), null);
  }
});

test('zero and equal endpoints select one byte; an offscreen cursor never clips', () => {
  for (const anchor of [0n, high, 0x20000000000001n]) {
    const selection = { anchor, focus: anchor };
    assert.deepEqual(selectionRange(selection), { start: anchor, end: anchor, count: 1n });
    assert.deepEqual(visibleSelection(selection, anchor, 1), { start: 0, end: 0 });
    assert.equal(windowOffset(anchor, anchor, 1), 0);
    assert.equal(windowOffset(anchor, anchor + 1n, 1), null);
    assert.equal(windowOffset(anchor + 1n, anchor, 1), null);
  }
});
