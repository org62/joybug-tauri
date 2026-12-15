// Shared PE address model: converts between the three coordinate systems a PE
// viewer cares about — file offset, RVA (relative virtual address), and VA
// (virtual address = load base + RVA) — and formats/parses per display mode.
//
// The hex view is addressed by file offset; the disassembly view by VA. A single
// display mode (VA/RVA/file) transforms what the user sees in both, and the
// address popover shows all three for any clickable element.

import type { ModuleExtraInfo } from "@/hooks/useModuleInfo";
import { hex, hexBig } from "@/lib/peDecode";

export type AddrMode = "va" | "rva" | "file";

export const ADDR_MODE_LABELS: Record<AddrMode, string> = {
  va: "VA",
  rva: "RVA",
  file: "File offset",
};

export interface PeSectionMap {
  virtAddr: number;
  virtSize: number;
  rawPtr: number;
  rawSize: number;
  /** IMAGE_SCN_MEM_EXECUTE — the section holds code. */
  exec: boolean;
}

// IMAGE_SCN_MEM_EXECUTE
const SCN_MEM_EXECUTE = 0x20000000;

export interface PeMapping {
  base: bigint;
  sections: PeSectionMap[];
}

export interface AddrTriple {
  va: bigint;
  rva: number;
  file: number;
}

export function buildMapping(info: ModuleExtraInfo, base: bigint): PeMapping {
  return {
    base,
    sections: info.sections.map((s) => ({
      virtAddr: s.VirtualAddress,
      virtSize: s.VirtualSize,
      rawPtr: s.PointerToRawData,
      rawSize: s.SizeOfRawData,
      exec: (s.Characteristics & SCN_MEM_EXECUTE) !== 0,
    })),
  };
}

/** The section `rva` falls in, or undefined for headers / outside any section. */
function sectionForRva(m: PeMapping, rva: number): PeSectionMap | undefined {
  return m.sections.find(
    (s) => rva >= s.virtAddr && rva < s.virtAddr + Math.max(s.virtSize, s.rawSize),
  );
}

/** True when `rva` falls in an executable section (points at code, not data). */
export function rvaIsExecutable(m: PeMapping, rva: number): boolean {
  return sectionForRva(m, rva)?.exec ?? false;
}

export function rvaToOffset(m: PeMapping, rva: number): number {
  const s = sectionForRva(m, rva);
  // headers / outside sections map identically
  return s ? s.rawPtr + (rva - s.virtAddr) : rva;
}

/** Triple plus "does this point at code", from a single section lookup — the
 *  pair every address link needs, on the tree's hottest render path. */
export function addrForRva(m: PeMapping, rva: number): { triple: AddrTriple; isCode: boolean } {
  const s = sectionForRva(m, rva);
  return {
    triple: { va: rvaToVa(m, rva), rva, file: s ? s.rawPtr + (rva - s.virtAddr) : rva },
    isCode: s?.exec ?? false,
  };
}

export function offsetToRva(m: PeMapping, offset: number): number {
  for (const s of m.sections) {
    if (s.rawSize > 0 && offset >= s.rawPtr && offset < s.rawPtr + s.rawSize) {
      return s.virtAddr + (offset - s.rawPtr);
    }
  }
  return offset;
}

export const rvaToVa = (m: PeMapping, rva: number): bigint => m.base + BigInt(rva >>> 0);
export const vaToRva = (m: PeMapping, va: bigint): number => Number(va - m.base);

export function tripleFromRva(m: PeMapping, rva: number): AddrTriple {
  return { va: rvaToVa(m, rva), rva, file: rvaToOffset(m, rva) };
}
export function tripleFromOffset(m: PeMapping, offset: number): AddrTriple {
  const rva = offsetToRva(m, offset);
  return { va: rvaToVa(m, rva), rva, file: offset };
}
export function tripleFromVa(m: PeMapping, va: bigint): AddrTriple {
  const rva = vaToRva(m, va);
  return { va, rva, file: rvaToOffset(m, rva) };
}

/** Exact image navigation, unlike display triples which map gaps identically.
 *  Emulator-private pages and zero-fill have no corresponding byte in Hex. */
export function fileOffsetForImageVa(info: ModuleExtraInfo, base: bigint, fileSize: number, va: bigint): number | null {
  const rva = va - base;
  const { SizeOfImage, SizeOfHeaders } = info.nt_headers.OptionalHeader;
  if (rva < 0n || rva >= BigInt(SizeOfImage)) return null;

  if (info.elf) {
    // The loader maps PT_LOAD segments, even for a sectionless ELF.
    // Later copies win where file-backed spans overlap.
    const { program_headers, min_vaddr } = info.elf;
    for (let i = program_headers.length - 1; i >= 0; i--) {
      const ph = program_headers[i];
      if (ph.p_type !== 1) continue;
      const start = info.elf_segment_rvas ? info.elf_segment_rvas[i] : ph.p_vaddr - min_vaddr;
      if (start === null || start < 0) continue;
      const delta = rva - BigInt(start);
      if (delta < 0n || delta >= BigInt(Math.min(ph.p_filesz, ph.p_memsz))) continue;
      const offset = BigInt(ph.p_offset) + delta;
      if (offset < BigInt(fileSize)) return Number(offset);
    }
    return null;
  }

  // PE RVAs and raw pointers are 32-bit; the image bound above makes this exact.
  const pos = Number(rva);
  for (let i = info.sections.length - 1; i >= 0; i--) {
    const section = info.sections[i];
    const delta = pos - section.VirtualAddress;
    if (delta < 0 || delta >= section.SizeOfRawData) continue;
    // MappedImage caps initialized data at the page-rounded virtual size.
    if (section.VirtualSize && delta >= Math.ceil(section.VirtualSize / 4096) * 4096) continue;
    const offset = section.PointerToRawData + delta;
    if (offset < fileSize) return offset;
  }
  return pos < SizeOfHeaders && pos < fileSize ? pos : null;
}

/** Interpret a user-typed numeric address (goto boxes). Values at or above
 * the load base are VAs regardless of display mode — a pasted VA works
 * anywhere; smaller values follow the display mode: RVA in VA/RVA modes, raw
 * file offset in file mode. */
export function tripleFromInput(m: PeMapping, value: bigint, mode: AddrMode): AddrTriple {
  if (value >= m.base) return tripleFromVa(m, value);
  if (mode === "file") return tripleFromOffset(m, Number(value));
  return tripleFromRva(m, Number(value));
}

/** Format a triple as the address string for the chosen display mode. */
export function formatAddr(t: AddrTriple, mode: AddrMode): string {
  switch (mode) {
    case "va": return hexBig(t.va, 0);
    case "rva": return hex(t.rva, 0);
    case "file": return hex(t.file, 0);
  }
}

/** Format a file offset directly (for the hex gutter, which is offset-native). */
export function formatOffset(m: PeMapping, offset: bigint, mode: AddrMode): string {
  return formatAddr(tripleFromOffset(m, Number(offset)), mode);
}

/** Format a VA directly (for the disassembly view, which is VA-native). */
export function formatVa(m: PeMapping, va: bigint, mode: AddrMode): string {
  return formatAddr(tripleFromVa(m, va), mode);
}
