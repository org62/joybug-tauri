// Type-system shared types + pure value-rendering helpers.
//
// Mirrors the Rust DTOs in `commands/types.rs`. Addresses are hex strings (JS number
// precision); byte-level values are read little-endian from a struct's memory blob.

import { parseAddress } from "@/lib/hexUtils";

export type TypeClass =
  | { kind: "int" }
  | { kind: "uint" }
  | { kind: "float" }
  | { kind: "bool" }
  | { kind: "char" }
  | { kind: "wchar" }
  | { kind: "void" }
  | { kind: "pointer"; pointee: TypeRef }
  | { kind: "array"; element: TypeRef; count: number }
  | { kind: "udt"; index: number }
  | { kind: "enum"; index: number }
  | { kind: "unknown" };

export interface TypeRef {
  name: string;
  size: number;
  class: TypeClass;
}

export interface TypeMember {
  name: string;
  offset: number;
  type_ref: TypeRef;
  bit_position: number | null;
  bit_length: number | null;
  module_base: string | null;
}

export interface TypeEnumValue {
  name: string;
  value: number;
}

export interface TypeLayout {
  name: string;
  size: number;
  kind: string; // "struct" | "class" | "union" | "enum"
  index: number;
  module_base: string; // hex
  members: TypeMember[];
  enum_values: TypeEnumValue[];
  source: string; // "pdb" | "custom"
}

export function layoutRef(layout: TypeLayout): TypeRef {
  return {
    name: layout.name, size: layout.size,
    class: { kind: layout.kind === "enum" ? "enum" : "udt", index: layout.index },
  };
}

export interface TypeSummary {
  name: string;
  size: number;
  kind: string;
  index: number;
  module_base: string;
  module_name: string;
  source: string;
}

export interface CustomFieldDef {
  name: string;
  type_expr: string;
  offset: number | null;
  comment: string | null;
}

export interface CustomTypeDef {
  id: string;
  name: string;
  fields: CustomFieldDef[];
  enum_values?: TypeEnumValue[];
  is_union: boolean;
  size: number | null;
  comment: string | null;
}

// -------------------------------------------------------------------------
// Address math (hex strings)
// -------------------------------------------------------------------------

export function parseHex(hex: string): bigint {
  return parseAddress(hex) ?? 0n;
}

export function toHex(v: bigint): string {
  return "0x" + v.toString(16).toUpperCase();
}

export function addHex(hex: string, delta: number | bigint): string {
  return toHex(parseHex(hex) + BigInt(delta));
}

// -------------------------------------------------------------------------
// Reading values from a little-endian byte blob
// -------------------------------------------------------------------------

function readUint(bytes: Uint8Array, off: number, size: number): bigint {
  let v = 0n;
  for (let i = 0; i < size; i++) {
    v |= BigInt(bytes[off + i] ?? 0) << BigInt(8 * i);
  }
  return v;
}

/** The wire format has no enum signedness. Compare only losslessly representable
 * enumerators against their storage bits; never round or guess from the name. */
export function enumMatches(value: number, bits: bigint, width: number): boolean {
  if (!Number.isSafeInteger(value) || width < 1 || width > 64) return false;
  const n = BigInt(value);
  return n >= 0n ? n === bits : BigInt.asIntN(width, bits) === n;
}

export function enumLabel(values: TypeEnumValue[], bits: bigint, width: number): string | undefined {
  return values.find(v => enumMatches(v.value, bits, width))?.name;
}

function printableChar(code: number): string {
  if (code === 0) return "\\0";
  if (code >= 0x20 && code < 0x7f) return String.fromCharCode(code);
  return "\\x" + code.toString(16).padStart(2, "0");
}

function decodeCharArray(bytes: Uint8Array, off: number, count: number): string {
  let out = "";
  for (let i = 0; i < count; i++) {
    const c = bytes[off + i] ?? 0;
    if (c === 0) break;
    out += printableChar(c);
  }
  return `"${out}"`;
}

function decodeWCharArray(bytes: Uint8Array, off: number, count: number): string {
  let out = "";
  for (let i = 0; i < count; i++) {
    const lo = bytes[off + i * 2] ?? 0;
    const hi = bytes[off + i * 2 + 1] ?? 0;
    const c = lo | (hi << 8);
    if (c === 0) break;
    out += c >= 0x20 && c < 0xffff ? String.fromCharCode(c) : printableChar(c);
  }
  return `L"${out}"`;
}

export interface RenderedValue {
  /** Display text for the member value. */
  text: string;
  /** For pointer members, the pointed-to address (hex), for following. */
  pointer?: string;
  /** Raw numeric value (for enum name lookup), when integral. */
  numeric?: bigint;
}

/** Render a member's value from the struct blob. `bytes` covers the whole struct
 * instance; `off` is the member offset. Returns "??" when the blob doesn't reach. */
export function renderValue(
  ref: TypeRef,
  bytes: Uint8Array | null,
  off: number,
  bitPosition: number | null,
  bitLength: number | null,
): RenderedValue {
  if (!bytes) return { text: "" };
  const size = ref.size;
  if (!Number.isSafeInteger(off) || off < 0 || !Number.isSafeInteger(size) || size <= 0 || off + size > bytes.length) {
    return { text: "??" };
  }
  const cls = ref.class;
  if (cls.kind === "array") {
    const el = cls.element;
    if (el.size <= 0 || cls.count * el.size !== size) return { text: "??" };
    if (el.class.kind === "char" && el.size === 1) return { text: decodeCharArray(bytes, off, cls.count) };
    if (el.class.kind === "wchar" && el.size === 2) return { text: decodeWCharArray(bytes, off, cls.count) };
    return { text: el.class.kind === "array" ? ref.name : `${el.name}[${cls.count}]` };
  }
  if (cls.kind === "udt") return { text: "" };
  if (!supportsScalar(ref)) return { text: "??" };
  const width = bitLength ?? size * 8;
  const pos = bitPosition ?? 0;
  if ((bitLength == null) !== (bitPosition == null) || !Number.isInteger(pos) || !Number.isInteger(width)
      || pos < 0 || width <= 0 || pos + width > size * 8
      || (bitLength != null && (cls.kind === "float" || cls.kind === "pointer"))) return { text: "??" };

  if (cls.kind === "float") {
    const dv = new DataView(bytes.buffer, bytes.byteOffset + off, size);
    return { text: String(size === 8 ? dv.getFloat64(0, true) : dv.getFloat32(0, true)) };
  }
  const bits = BigInt.asUintN(width, readUint(bytes, off, size) >> BigInt(pos));
  const numeric = cls.kind === "int" ? BigInt.asIntN(width, bits) : bits;
  switch (cls.kind) {
    case "int":
    case "uint":
      return { text: `${numeric} (${toHex(bits)})`, numeric };
    case "bool":
      return { text: numeric === 0n ? "false" : "true", numeric };
    case "char":
    case "wchar":
      return { text: `${cls.kind === "char" ? "" : "L"}'${printableChar(Number(numeric))}' (${numeric})`, numeric };
    case "pointer":
      return { text: toHex(bits), pointer: toHex(bits), numeric };
    case "enum":
      return { text: toHex(bits), numeric };
    default:
      return { text: "??" };
  }
}

export function supportsScalar({ size, class: cls }: TypeRef): boolean {
  switch (cls.kind) {
    case "pointer":
    case "float": return size === 4 || size === 8;
    case "char": return size === 1;
    case "wchar": return size === 2;
    case "int":
    case "uint":
    case "enum":
    case "bool": return size === 1 || size === 2 || size === 4 || size === 8;
    default: return false;
  }
}

/** True when a member can be expanded into a nested struct/enum/array view. */
export function isExpandable(ref: TypeRef): boolean {
  const k = ref.class.kind;
  if (k === "udt" || k === "enum") return true;
  if (k === "pointer") {
    const pk = ref.class.pointee.class.kind;
    return pk === "udt" || pk === "enum";
  }
  return k === "array";
}
