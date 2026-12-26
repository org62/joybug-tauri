import { BYTES_PER_ROW } from './hexUtils';

/** Absolute inclusive endpoints. Only intersected window offsets become numbers. */
export interface HexSelection {
  anchor: bigint;
  focus: bigint;
}

export function selectionRange({ anchor, focus }: HexSelection) {
  const [start, end] = anchor <= focus ? [anchor, focus] : [focus, anchor];
  return { start, end, count: end - start + 1n };
}

/** Clipboard size is measured after expanding Dump rows and clipping file padding. */
export function copyRange(selection: HexSelection, dump: boolean, fileLength?: bigint) {
  const { start, end, count } = selectionRange(selection);
  const row = BigInt(BYTES_PER_ROW);
  const from = dump ? start - start % row : start;
  const paddedEnd = dump ? end - end % row + row : end + 1n;
  const until = fileLength !== undefined && paddedEnd > fileLength ? fileLength : paddedEnd;
  if (until - from > 1024n * 1024n) return null;
  return { from, until, size: Number(until - from), count };
}

export function windowOffset(address: bigint, base: bigint, length: number): number | null {
  const delta = address - base;
  return delta >= 0n && delta < BigInt(length) ? Number(delta) : null;
}

export function visibleSelection(selection: HexSelection | null, base: bigint, length: number) {
  if (!selection || !length) return null;
  const { start, end } = selectionRange(selection);
  const last = base + BigInt(length - 1);
  if (end < base || start > last) return null;
  return {
    start: start <= base ? 0 : Number(start - base),
    end: end >= last ? length - 1 : Number(end - base),
  };
}
