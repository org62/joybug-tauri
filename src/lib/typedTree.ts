import { resolveLayout, type ExpressionTypes } from "@/lib/addressExpression";
import {
  enumLabel, isExpandable, renderValue, supportsScalar, toHex,
  type RenderedValue, type TypeEnumValue, type TypeLayout, type TypeMember, type TypeRef,
} from "@/lib/typeSystem";

const MAX_ARRAY_EXPAND = 64;

interface TreeRow {
  path: string;
  member: TypeMember;
  value: RenderedValue;
  inlineEnum: boolean;
  child?: TypedTree;
  error?: string;
}

export interface TypedTree {
  address: bigint | null;
  bytes: Uint8Array | null;
  rows: TreeRow[];
  truncated?: boolean;
  enumeration?: { values: TypeEnumValue[]; current?: bigint; width: number };
}

/** Flatten fixed arrays in row-major order. The display budget applies to the
 * whole array, not independently to each dimension. */
function arrayMembers(ref: TypeRef) {
  const members: TypeMember[] = [];
  let truncated = false;
  function visit(type: TypeRef, offset: number, name: string) {
    if (type.class.kind !== "array") {
      members.push({ name, offset, type_ref: type, bit_position: null, bit_length: null, module_base: null });
      return;
    }
    const { element, count } = type.class;
    if (!Number.isSafeInteger(count) || count <= 0 || !Number.isSafeInteger(element.size) || element.size <= 0 ||
        !Number.isSafeInteger(type.size) || element.size * count !== type.size) {
      throw new Error(`Invalid array bounds or stride for ${type.name}`);
    }
    for (let i = 0; i < count; i++) {
      if (members.length === MAX_ARRAY_EXPAND) {
        truncated = true;
        break;
      }
      visit(element, offset + i * element.size, `${name}[${i}]`);
    }
  }
  visit(ref, 0, "");
  return { members, truncated };
}

/** Load one pass through the open branches. Null addresses inspect layouts
 * only. Inline fields share the parent's bytes; only following a pointer
 * starts another read. No addresses or memory survive into the next pass. */
export function loadTypedTree(
  types: ExpressionTypes,
  ref: TypeRef,
  moduleBase: string,
  address: bigint | null,
  expanded: ReadonlySet<string>,
  layout?: TypeLayout,
  pointerSize = 8,
): Promise<TypedTree> {
  async function load(
    type: TypeRef, base: string, at: bigint | null, path: string,
    known?: TypeLayout, inline?: Uint8Array,
  ): Promise<TypedTree> {
    if (at === 0n) throw new Error("Cannot follow a null pointer");
    const array = type.class.kind === "array";
    const definition = array ? arrayMembers(type) : known ?? await resolveLayout(types, type, base);
    const { members } = definition;
    const last = members[members.length - 1];
    // A standalone array can be much larger than its visible prefix.
    const size = "size" in definition ? definition.size : last.offset + last.type_ref.size;
    let bytes = inline ?? null;
    if (at !== null) {
      if (!Number.isSafeInteger(size) || size <= 0 || at < 0n || at + BigInt(size) > (1n << BigInt(pointerSize * 8))) {
        throw new Error("Invalid object range");
      }
      bytes ??= await types.readMemory(toHex(at), size);
      if (!bytes?.length) throw new Error(`Cannot read ${size} bytes at ${toHex(at)}`);
    }
    const tree: TypedTree = { address: at, bytes, rows: [] };
    if ("truncated" in definition) tree.truncated = definition.truncated;
    if ("kind" in definition && definition.kind === "enum") {
      tree.enumeration = {
        values: definition.enum_values, current: renderValue(type, bytes, 0, null, null).numeric, width: size * 8,
      };
      return tree;
    }

    const parentBase = "module_base" in definition ? definition.module_base : base;
    const pending: Promise<void>[] = [];
    for (const [index, member] of members.entries()) {
      const { type_ref: field, offset, bit_position, bit_length } = member;
      const validOffset = Number.isSafeInteger(offset) && offset >= 0 && offset + field.size <= size;
      const value = validOffset ? renderValue(field, bytes, offset, bit_position, bit_length) : { text: "??" };
      const isEnum = field.class.kind === "enum";
      // Array expansion already requests its enum lists in layout-only mode.
      const inlineEnum = array && isEnum && at === null;
      const row: TreeRow = { path: `${path}/${index}:${member.name}`, member, value, inlineEnum };
      tree.rows.push(row);
      const open = inlineEnum || (isExpandable(field) && expanded.has(row.path));
      // A partial blob (including the 1 MiB IPC cap) still covers its prefix.
      // Fetch only missing visible scalars; a truncated scalar is never padded.
      const outside = bytes && offset >= bytes.length && validOffset && supportsScalar(field);
      if (!open && !outside && !(isEnum && value.numeric !== undefined)) continue;
      const fieldBase = member.module_base ?? parentBase;
      pending.push((async () => {
        try {
          if (!validOffset) throw new Error(`Invalid offset for ${member.name}`);
          if (outside && at !== null) {
            const extra = await types.readMemory(toHex(at + BigInt(offset)), field.size);
            if (extra?.length === field.size) Object.assign(value, renderValue(field, extra, 0, bit_position, bit_length));
            if (!open && !isEnum) return;
          }
          if (isEnum) {
            const { enum_values: values } = await resolveLayout(types, field, fieldBase);
            const width = bit_length ?? field.size * 8;
            if (value.numeric !== undefined) {
              const label = enumLabel(values, value.numeric, width);
              if (label !== undefined) value.text += ` (${label})`;
            }
            if (open) row.child = { address: null, bytes: null, rows: [], enumeration: { values, current: value.numeric, width } };
          } else if (field.class.kind === "pointer") {
            if (at !== null && value.numeric === undefined) throw new Error(`Cannot read pointer ${member.name}`);
            row.child = await load(field.class.pointee, fieldBase, value.numeric ?? null, row.path);
          } else {
            const inlineBytes = bytes && offset < bytes.length ? bytes.subarray(offset, offset + field.size) : undefined;
            row.child = await load(field, fieldBase, at === null ? null : at + BigInt(offset), row.path, undefined, inlineBytes);
          }
        } catch (error) {
          row.error = error instanceof Error ? error.message : String(error);
        }
      })());
    }
    await Promise.all(pending);
    return tree;
  }
  return load(ref, moduleBase, address, "", layout);
}
