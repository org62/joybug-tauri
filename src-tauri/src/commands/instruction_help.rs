//! Describe one listing row, without consulting a session or re-reading target memory.
use joybug_core::interfaces::Architecture;
use serde::Serialize;
use std::fmt::Write;
use zydis::{
    ffi::{DecodedOperandKind as Kind, MemoryInfo, Prefix},
    Decoder, Instruction, InstructionAttributes as Attr, InstructionSegment as Part,
    MemoryOperandType, OperandEncoding as Encoding, OperandVisibility, PrefixType, Register, VisibleOperands,
};

type Insn = Instruction<VisibleOperands>;

#[derive(Serialize)]
pub struct Segment {
    offset: u8,
    size: u8,
    label: &'static str,
    detail: String,
    bits: Vec<BitField>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BitField {
    byte_offset: u8,
    high: u8,
    low: u8,
    label: &'static str,
    detail: String,
}

fn field(byte_offset: u8, high: u8, low: u8, label: &'static str, detail: impl Into<String>) -> BitField {
    BitField { byte_offset, high, low, label, detail: detail.into() }
}

#[tauri::command]
pub fn inspect_x86_encoding(arch: Architecture, bytes: Vec<u8>) -> Option<Vec<Segment>> {
    if !(1..=zydis::MAX_INSTRUCTION_LENGTH).contains(&bytes.len()) {
        return None;
    }
    let decoder = match arch {
        Architecture::X86 => Decoder::new32(),
        Architecture::X64 => Decoder::new64(),
        Architecture::Arm64 => return None,
    };
    let insn = decoder.decode_first::<VisibleOperands>(&bytes).ok()??;
    if usize::from(insn.length) != bytes.len() {
        return None;
    }

    let parts = insn.segments().ok()?;
    let mut segments = Vec::with_capacity(parts.count as usize);
    for part in &parts {
        let (offset, size) = (part.offset, part.size);
        let (label, detail, bits) = match part.ty {
            Part::NONE => return None,
            Part::PREFIXES => {
                // One Zydis span can contain both ignored and operative prefixes.
                for pos in offset..offset + size {
                    segments.push(Segment {
                        offset: pos,
                        size: 1,
                        label: "Legacy prefix",
                        detail: prefix(&insn.raw.prefixes[pos as usize], insn.attributes).into(),
                        bits: vec![],
                    });
                }
                continue;
            }
            Part::REX => ("REX", "Effective register and operand-size prefix".into(), rex(&insn, offset)),
            Part::XOP | Part::VEX | Part::EVEX | Part::MVEX => {
                let label = match part.ty {
                    Part::XOP => "XOP",
                    Part::VEX => "VEX",
                    Part::EVEX => "EVEX",
                    _ => "MVEX",
                };
                let mut bits = Vec::new();
                // vvvv shares the pp byte; the four-byte encodings append a control byte.
                let pp = offset + size.min(3) - 1;
                let source = register(&insn, Encoding::NDSNDD);
                if let Some(reg) = source {
                    let selector = if size == 4 { "vvvv and V′" } else { "vvvv" };
                    bits.push(field(pp, 6, 3, "vvvv", format!("Inverted {selector} select {reg:?}")));
                }
                if size < 4 {
                    bits.push(field(pp, 2, 2, "L", "Vector length or opcode selector"));
                }
                bits.push(field(pp, 1, 0, "pp", match bytes[pp as usize] & 3 {
                    0 => "No embedded legacy prefix",
                    1 => "Embedded 66 opcode selector",
                    2 => "Embedded F3 opcode selector",
                    _ => "Embedded F2 opcode selector",
                }));
                if size == 4 {
                    if part.ty == Part::EVEX {
                        bits.push(field(offset + 3, 7, 7, "z", format!("Mask mode: {:?}", insn.avx.mask_mode)));
                        let length = if insn.avx.has_sae {
                            format!("Rounding control: {:?}", insn.avx.rounding_mode)
                        } else {
                            format!("Length selector; decoded vector length {} bits", insn.avx.vector_length)
                        };
                        bits.push(field(offset + 3, 6, 5, "L′L", length));
                        bits.push(field(offset + 3, 4, 4, "b", "Broadcast, rounding or exception control"));
                    }
                    if let Some(reg) = source {
                        bits.push(field(offset + 3, 3, 3, "V′", format!("Inverted high bit of {reg:?}")));
                    }
                }
                if let Some(mask) = register(&insn, Encoding::MASK) {
                    let name = if part.ty == Part::EVEX { "aaa" } else { "kkk" };
                    let detail = if mask == Register::K0 { "No writemask".into() } else { format!("Mask {mask:?}") };
                    bits.push(field(offset + 3, 2, 0, name, detail));
                }
                (label, format!("Encoding prefix; opcode map {:?}", insn.opcode_map), bits)
            }
            Part::OPCODE => {
                let mut detail = format!("{:?}", insn.mnemonic);
                for op in insn.visible_operands().iter().filter(|op| op.visibility == OperandVisibility::IMPLICIT) {
                    match &op.kind {
                        Kind::Reg(r) => write!(detail, "; implicit {r:?}").unwrap(),
                        Kind::Imm(i) => write!(detail, "; implicit {}", i.value).unwrap(),
                        _ => {}
                    }
                }
                let mut bits = Vec::new();
                if let Some(reg) = register(&insn, Encoding::OPCODE) {
                    bits.push(field(offset + size - 1, 2, 0, "+r", format!("Opcode register {reg:?}")));
                }
                ("Opcode", detail, bits)
            }
            Part::MODRM => ("ModR/M", "Operand and addressing selectors".into(), modrm(&insn, offset, bytes[offset as usize])),
            Part::SIB => ("SIB", "Scale, index and base".into(), sib(&insn, offset)),
            Part::DISPLACEMENT => {
                let disp = &insn.raw.disp;
                let mut detail = format!("disp{} = {:+}", disp.size, disp.value);
                if let Some(mem) = memory(&insn) {
                    if mem.disp.displacement != disp.value {
                        write!(detail, "; scaled offset {:+}", mem.disp.displacement).unwrap();
                    }
                }
                ("Displacement", detail, vec![])
            }
            Part::IMMEDIATE => {
                let imm = insn.raw.imm.iter().find(|i| i.offset == offset && i.size != 0)?;
                if imm.is_relative {
                    ("Relative offset", format!("{:+} from the next instruction", imm.value as i64), vec![])
                } else if let Some(reg) = register(&insn, Encoding::IS4) {
                    let high = if arch == Architecture::X64 { 7 } else { 6 };
                    let mut bits = vec![field(offset, high, 4, "/is4", format!("Register {reg:?}"))];
                    for op in insn.visible_operands().iter().filter(|op| op.encoding == Encoding::IS4) {
                        if let Kind::Imm(i) = &op.kind {
                            bits.push(field(offset, 3, 0, "imm4", format!("Immediate {}", i.value)));
                        }
                    }
                    ("Immediate", "Embedded register selector".into(), bits)
                } else {
                    let detail = if imm.is_signed {
                        format!("imm{} = {}", imm.size, imm.value as i64)
                    } else {
                        format!("imm{} = {}", imm.size, imm.value)
                    };
                    ("Immediate", detail, vec![])
                }
            }
        };
        segments.push(Segment { offset, size, label, detail, bits });
    }
    Some(segments)
}

fn prefix(p: &Prefix, attrs: Attr) -> &'static str {
    match p.ty {
        PrefixType::IGNORED => "Ignored prefix",
        PrefixType::MANDATORY => "Mandatory opcode selector",
        PrefixType::EFFECTIVE => match p.value {
            0x66 => "Operand-size override",
            0x67 => "Address-size override",
            0xf0 => "LOCK: atomic memory operation",
            0xf2 if attrs.contains(Attr::HAS_XACQUIRE) => "XACQUIRE: lock elision hint",
            0xf3 if attrs.contains(Attr::HAS_XRELEASE) => "XRELEASE: lock elision hint",
            0xf2 if attrs.contains(Attr::HAS_BND) => "BND: preserve bounds registers",
            0xf2 => "REPNE: repeat while not equal",
            0xf3 if attrs.contains(Attr::HAS_REPE) => "REPE: repeat while equal",
            0xf3 => "REP: repeat by count",
            0x2e if attrs.contains(Attr::HAS_BRANCH_NOT_TAKEN) => "Branch hint: not taken",
            0x3e if attrs.contains(Attr::HAS_BRANCH_TAKEN) => "Branch hint: taken",
            0x3e if attrs.contains(Attr::HAS_NOTRACK) => "NOTRACK: suppress indirect branch tracking",
            0x26 => "ES segment override",
            0x2e => "CS segment override",
            0x36 => "SS segment override",
            0x3e => "DS segment override",
            0x64 => "FS segment override",
            0x65 => "GS segment override",
            _ => "Effective prefix",
        },
    }
}

fn register(insn: &Insn, encoding: Encoding) -> Option<Register> {
    insn.visible_operands().iter().find_map(|op| match op.kind {
        Kind::Reg(reg) if op.encoding == encoding => Some(reg),
        _ => None,
    })
}

fn memory(insn: &Insn) -> Option<&MemoryInfo> {
    insn.visible_operands().iter().find_map(|op| match &op.kind {
        Kind::Mem(mem) => Some(mem),
        _ => None,
    })
}

fn rex(insn: &Insn, offset: u8) -> Vec<BitField> {
    let mem = memory(insn);
    let index = mem.map(|m| m.index).filter(|r| *r != Register::NONE);
    let base = register(insn, Encoding::MODRM_RM)
        .or_else(|| register(insn, Encoding::OPCODE))
        .or_else(|| mem.map(|m| m.base).filter(|r| !matches!(r, Register::NONE | Register::RIP | Register::EIP)));
    let extension = |reg: Option<Register>| match reg {
        Some(r) => format!("Register extension for {r:?}"),
        None => "Unused register extension".into(),
    };
    vec![
        field(offset, 3, 3, "W", format!("Size selector where supported; operand width {} bits", insn.operand_width)),
        field(offset, 2, 2, "R", extension(register(insn, Encoding::MODRM_REG))),
        field(offset, 1, 1, "X", extension(index)),
        field(offset, 0, 0, "B", extension(base)),
    ]
}

// The Rust binding pads its tagged prefix union differently from C. Read the
// selector at the decoder's segment offset, not via raw.modrm or raw.sib.
fn modrm(insn: &Insn, offset: u8, byte: u8) -> Vec<BitField> {
    let reg = match register(insn, Encoding::MODRM_REG) {
        Some(r) => format!("Register {r:?}"),
        None => format!("/{} opcode extension", (byte >> 3) & 7),
    };
    let (mode, rm) = if let Some(r) = register(insn, Encoding::MODRM_RM) {
        ("Register-direct".into(), format!("Register {r:?}"))
    } else if let Some(mem) = memory(insn) {
        let mode = match insn.raw.disp.size {
            0 => "Memory without displacement".into(),
            width => format!("Memory with disp{width}"),
        };
        let rm = if insn.attributes.contains(Attr::HAS_SIB) {
            "Address uses SIB".into()
        } else if mem.base == Register::NONE {
            "Displacement only".into()
        } else if mem.index != Register::NONE {
            format!("{:?} + {:?}", mem.base, mem.index)
        } else {
            format!("Base {:?}", mem.base)
        };
        (mode, rm)
    } else {
        ("Opcode-specific mode".into(), "No encoded r/m operand".into())
    };
    vec![field(offset, 7, 6, "mod", mode), field(offset, 5, 3, "reg", reg), field(offset, 2, 0, "r/m", rm)]
}

fn sib(insn: &Insn, offset: u8) -> Vec<BitField> {
    let mem = memory(insn);
    let index = mem.map_or(Register::NONE, |m| m.index);
    let base = mem.map_or(Register::NONE, |m| m.base);
    let scale = mem.map_or(0, |m| m.scale);
    let (scale, index) = if index == Register::NONE {
        ("Unused".into(), "No index".into())
    } else if mem.is_some_and(|m| m.ty == MemoryOperandType::MIB) {
        ("Ignored for MIB".into(), format!("{index:?} supplies a separate pointer, not an address term"))
    } else {
        (format!("×{scale}"), format!("{index:?} × {scale}"))
    };
    vec![
        field(offset, 7, 6, "scale", scale),
        field(offset, 5, 3, "index", index),
        field(offset, 2, 0, "base", if base == Register::NONE { "No base".into() } else { format!("Base {base:?}") }),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use Architecture::{Arm64, X64, X86};

    fn decode(arch: Architecture, bytes: &[u8]) -> Vec<Segment> {
        let segments = inspect_x86_encoding(arch, bytes.to_vec()).unwrap();
        let mut next = 0;
        for s in &segments {
            assert_eq!(s.offset, next);
            assert_ne!(s.size, 0);
            next += s.size;
            for b in &s.bits {
                assert!((s.offset..next).contains(&b.byte_offset));
                assert!(b.low <= b.high && b.high < 8);
            }
        }
        assert_eq!(next as usize, bytes.len());
        segments
    }

    #[test]
    fn add_with_indexed_address() {
        let bytes = [0x48, 0x83, 0x44, 0x8b, 0x10, 7];
        let s = decode(X64, &bytes);
        assert_eq!(s.iter().map(|p| p.label).collect::<Vec<_>>(),
            ["REX", "Opcode", "ModR/M", "SIB", "Displacement", "Immediate"]);
        let values = |part: &Segment| part.bits.iter().map(|b| {
            (b.label, (bytes[b.byte_offset as usize] >> b.low) & (0xff >> (7 - b.high + b.low)))
        }).collect::<Vec<_>>();
        assert_eq!(values(&s[0]), [("W", 1), ("R", 0), ("X", 0), ("B", 0)]);
        assert_eq!(s[1].detail, "ADD");
        assert_eq!(values(&s[2]), [("mod", 1), ("reg", 0), ("r/m", 4)]);
        assert!(s[2].bits[0].detail.contains("disp8"));
        assert!(s[2].bits[1].detail.contains("/0"));
        assert!(s[2].bits[2].detail.contains("SIB"));
        assert_eq!(values(&s[3]), [("scale", 2), ("index", 1), ("base", 3)]);
        assert!(s[3].bits[1].detail.contains("RCX × 4"));
        assert!(s[3].bits[2].detail.contains("RBX"));
        assert_eq!(s[4].detail, "disp8 = +16");
        assert_eq!(s[5].detail, "imm8 = 7");
    }

    #[test]
    fn target_mode_and_register_direct() {
        let dec = decode(X86, &[0x48]);
        assert_eq!(dec[0].detail, "DEC");
        assert!(dec[0].bits[0].detail.contains("EAX"));
        let s = decode(X64, &[0x66, 0x83, 0xc0, 1]);
        assert_eq!(s[0].detail, "Operand-size override");
        assert_eq!(s[2].bits[0].detail, "Register-direct");
        assert_eq!(s[2].bits[2].detail, "Register AX");
        assert_eq!(s[3].label, "Immediate");
        let mov = decode(X64, &[0x4d, 0x89, 0xc8]);
        assert_eq!(mov[2].bits[1].detail, "Register R9");
        assert_eq!(mov[2].bits[2].detail, "Register R8");
    }

    #[test]
    fn opcode_selectors_and_vector_prefixes() {
        let movsd = decode(X64, &[0xf2, 0x0f, 0x10, 0xc1]);
        assert!(movsd[0].detail.contains("Mandatory"));
        let vex = decode(X64, &[0xc5, 0xf8, 0x77]);
        assert_eq!((vex[0].label, vex[0].size), ("VEX", 2));
        let evex = decode(X64, &[0x62, 0xf1, 0x7c, 0x48, 0x58, 0xc1]);
        assert_eq!((evex[0].label, evex[0].size), ("EVEX", 4));
        assert!(evex[0].bits.iter().any(|b| b.label == "vvvv" && b.detail.contains("ZMM0")));
        let pfadd = decode(X86, &[0x0f, 0x0f, 0xc1, 0x9e]);
        assert_eq!((pfadd[0].label, pfadd[0].size), ("Opcode", 2));
        assert_eq!(pfadd[1].label, "ModR/M");
        assert_eq!((pfadd[2].label, pfadd[2].offset), ("Opcode", 3));
    }

    #[test]
    fn immediates_are_separate_from_implicit_values_and_relative_offsets() {
        let enter = decode(X64, &[0xc8, 0x34, 0x12, 2]);
        assert_eq!((enter[1].size, enter[1].detail.as_str()), (2, "imm16 = 4660"));
        assert_eq!((enter[2].size, enter[2].detail.as_str()), (1, "imm8 = 2"));
        let shift = decode(X64, &[0xd1, 0xe0]);
        assert!(shift[0].detail.contains("implicit 1"));
        let jmp = decode(X64, &[0xeb, 0xfe]);
        assert_eq!(jmp[1].label, "Relative offset");
        assert!(jmp[1].detail.contains("-2"));
    }

    #[test]
    fn register_extension_and_address_exceptions() {
        let add = decode(X64, &[0x4c, 0x83, 0xc0, 1]);
        assert!(add[0].bits[1].detail.contains("Unused"));
        let evex = decode(X64, &[0x62, 0xf1, 0x7c, 0x40, 0x58, 0xc1]);
        assert!(evex[0].bits.iter().any(|b| b.label == "V′" && b.byte_offset == 3 && b.low == 3 && b.detail.contains("ZMM16")));
        let blend = decode(X86, &[0xc4, 0xe3, 0x79, 0x4a, 0xc1, 0x90]);
        let selector = &blend.last().unwrap().bits[0];
        assert_eq!((selector.high, selector.low), (6, 4));
        assert!(selector.detail.contains("XMM1"));
        let bnd = decode(X64, &[0x0f, 0x1a, 0x44, 0x8b, 0x10]);
        assert!(bnd[2].bits[0].detail.contains("Ignored"));
        assert!(bnd[2].bits[1].detail.contains("separate pointer"));
    }

    #[test]
    fn rejects_non_rows() {
        for bytes in [vec![], vec![0x48], vec![0x83, 0xc0], vec![0x90, 0x90], vec![0x66; 16]] {
            assert!(inspect_x86_encoding(X64, bytes).is_none());
        }
        assert!(inspect_x86_encoding(Arm64, vec![0x90]).is_none());
    }
}
