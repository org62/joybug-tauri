/// Data structures used only by command return types (not shared with session processing)

#[derive(serde::Serialize)]
pub struct ModuleData {
    pub name: String,
    pub base_address: String,
    pub size: u64,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub guest_scope: Option<String>,
}

#[derive(serde::Serialize)]
pub struct ThreadData {
    pub id: u32,
    pub start_address: Option<String>,
    /// Windows kernel count including debug freezes; Linux logical count; unavailable queries are null.
    pub suspend_count: Option<u32>,
    pub name: Option<String>,
    pub teb_address: Option<String>,
    pub teb_architecture: Option<joybug_core::interfaces::Architecture>,
    pub instruction_pointer: Option<String>,
    pub instruction_pointer_architecture: Option<joybug_core::interfaces::Architecture>,
    pub priority: Option<i32>,
    pub thread_state: Option<u32>,
    pub wait_reason: Option<u32>,
    pub last_error: Option<u32>,
    /// Decimal strings preserve all 64 bits across JSON/JavaScript.
    pub user_time_100ns: Option<String>,
    pub kernel_time_100ns: Option<String>,
    pub creation_time_filetime_100ns: Option<String>,
    pub cpu_cycles: Option<String>,
}

impl From<&joybug_core::protocol_io::ThreadInfo> for ThreadData {
    fn from(t: &joybug_core::protocol_io::ThreadInfo) -> Self {
        ThreadData {
            id: t.tid,
            start_address: (t.start_address != 0).then(|| format!("0x{:X}", t.start_address)),
            suspend_count: t.suspend_count,
            name: t.name.clone(),
            teb_address: t.teb_address.map(|a| format!("0x{:X}", a)),
            teb_architecture: t.teb_architecture,
            instruction_pointer: t.instruction_pointer.map(|a| format!("0x{:X}", a)),
            instruction_pointer_architecture: t.instruction_pointer_architecture,
            priority: t.priority,
            thread_state: t.thread_state,
            wait_reason: t.wait_reason,
            last_error: t.last_error,
            user_time_100ns: t.user_time_100ns.map(|v| v.to_string()),
            kernel_time_100ns: t.kernel_time_100ns.map(|v| v.to_string()),
            creation_time_filetime_100ns: t.creation_time_filetime_100ns.map(|v| v.to_string()),
            cpu_cycles: t.cpu_cycles.map(|v| v.to_string()),
        }
    }
}

/// Outcome of one per-thread control call (suspend / resume / terminate).
#[derive(serde::Serialize)]
pub struct ThreadActionResult {
    pub tid: u32,
    pub error: Option<String>,
}

/// One range of a `set_memory_protection` request.
#[derive(serde::Deserialize)]
pub struct ProtectRange {
    /// Hex address ("0x...").
    pub address: String,
    pub size: u64,
}

/// Outcome of one range of a `set_memory_protection` request.
#[derive(serde::Serialize)]
pub struct ProtectResult {
    pub address: String,
    pub size: u64,
    /// Protection the first page had, when the change went through.
    pub old_protect: Option<u32>,
    pub error: Option<String>,
}


#[derive(serde::Serialize)]
pub struct ModuleSymbolStatusData {
    pub module_path: String,
    pub base_address: String,
    /// "loaded" | "loading" | "failed" | "not_requested"
    pub status: String,
    pub symbol_count: Option<usize>,
    pub error: Option<String>,
    pub pdb_path: Option<String>,
    /// The module's source line table: "none" | "loading" | "ready". Parsed
    /// in the background on the first source-level request.
    pub line_info: &'static str,
    pub symbol_jobs: u32,
    pub oldest_symbol_job: Option<joybug_core::protocol::SymbolWorkSample>,
    pub line_job: Option<joybug_core::protocol::SymbolWorkSample>,
}

#[derive(serde::Serialize)]
pub struct PdbMismatchData {
    pub pe_guid: String,
    pub pe_age: u32,
    pub pdb_guid: String,
    pub pdb_age: u32,
}

#[derive(serde::Serialize)]
pub struct PdbLoadResultData {
    pub loaded: bool,
    pub symbol_count: Option<usize>,
    pub mismatch: Option<PdbMismatchData>,
}

// ---------------------------------------------------------------------------
// Type system (PDB TPI + user-defined) frontend DTOs.
//
// Mirror joybug-core's `TypeLayout`/`TypeSummary`/`TypeRef`, but with 64-bit addresses
// as hex strings (JS number precision) and a `source` tag so PDB and custom types
// render through the same UI.
// ---------------------------------------------------------------------------

/// Broad value category of a type. Tagged enum: `{ kind: "pointer", pointee: {..} }`.
#[derive(serde::Serialize, serde::Deserialize, Clone)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TypeClassData {
    Int,
    UInt,
    Float,
    Bool,
    Char,
    WChar,
    Void,
    Pointer { pointee: Box<TypeRefData> },
    Array { element: Box<TypeRefData>, count: u32 },
    Udt { index: u32 },
    Enum { index: u32 },
    Unknown,
}

#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub struct TypeRefData {
    pub name: String,
    pub size: u32,
    pub class: TypeClassData,
}

#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub struct TypeMemberData {
    pub name: String,
    pub offset: u32,
    pub type_ref: TypeRefData,
    pub bit_position: Option<u8>,
    pub bit_length: Option<u8>,
    /// Overrides the layout's `module_base` when expanding this member's nested UDT
    /// by index (used when a custom type references a PDB type in another module).
    /// `None` = inherit the containing layout's `module_base`.
    #[serde(default)]
    pub module_base: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
pub struct TypeEnumValueData {
    pub name: String,
    pub value: i64,
}

#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub struct TypeLayoutData {
    pub name: String,
    pub size: u32,
    /// "struct" | "class" | "union" | "enum"
    pub kind: String,
    /// TPI index within the owning module's PDB (0 for custom types).
    pub index: u32,
    /// Base address (hex) of the module whose PDB defines this type ("0x0" for custom).
    pub module_base: String,
    pub members: Vec<TypeMemberData>,
    pub enum_values: Vec<TypeEnumValueData>,
    /// "pdb" | "custom"
    pub source: String,
}

#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub struct TypeSummaryData {
    pub name: String,
    pub size: u32,
    pub kind: String,
    pub index: u32,
    pub module_base: String,
    pub module_name: String,
    pub source: String,
}

fn udt_kind_str(kind: joybug_core::protocol_io::UdtKind) -> &'static str {
    use joybug_core::protocol_io::UdtKind;
    match kind {
        UdtKind::Struct => "struct",
        UdtKind::Class => "class",
        UdtKind::Union => "union",
        UdtKind::Enum => "enum",
    }
}

impl From<joybug_core::protocol_io::TypeClass> for TypeClassData {
    fn from(c: joybug_core::protocol_io::TypeClass) -> Self {
        use joybug_core::protocol_io::TypeClass;
        match c {
            TypeClass::Int => TypeClassData::Int,
            TypeClass::UInt => TypeClassData::UInt,
            TypeClass::Float => TypeClassData::Float,
            TypeClass::Bool => TypeClassData::Bool,
            TypeClass::Char => TypeClassData::Char,
            TypeClass::WChar => TypeClassData::WChar,
            TypeClass::Void => TypeClassData::Void,
            TypeClass::Pointer { pointee } => TypeClassData::Pointer {
                pointee: Box::new((*pointee).into()),
            },
            TypeClass::Array { element, count } => TypeClassData::Array {
                element: Box::new((*element).into()),
                count,
            },
            TypeClass::Udt { index } => TypeClassData::Udt { index },
            TypeClass::Enum { index } => TypeClassData::Enum { index },
            TypeClass::Unknown => TypeClassData::Unknown,
        }
    }
}

impl From<joybug_core::protocol_io::TypeRef> for TypeRefData {
    fn from(r: joybug_core::protocol_io::TypeRef) -> Self {
        TypeRefData {
            name: r.name,
            size: r.size,
            class: r.class.into(),
        }
    }
}

impl From<joybug_core::protocol_io::TypeMember> for TypeMemberData {
    fn from(m: joybug_core::protocol_io::TypeMember) -> Self {
        TypeMemberData {
            name: m.name,
            offset: m.offset,
            type_ref: m.type_ref.into(),
            bit_position: m.bit_position,
            bit_length: m.bit_length,
            // PDB members inherit the layout's module_base (same PDB).
            module_base: None,
        }
    }
}

impl From<joybug_core::protocol_io::TypeLayout> for TypeLayoutData {
    fn from(l: joybug_core::protocol_io::TypeLayout) -> Self {
        TypeLayoutData {
            name: l.name,
            size: l.size,
            kind: udt_kind_str(l.kind).to_string(),
            index: l.index,
            module_base: format!("0x{:X}", l.module_base),
            members: l.members.into_iter().map(Into::into).collect(),
            enum_values: l
                .enum_values
                .into_iter()
                .map(|v| TypeEnumValueData { name: v.name, value: v.value })
                .collect(),
            source: "pdb".to_string(),
        }
    }
}

impl From<joybug_core::protocol_io::TypeSummary> for TypeSummaryData {
    fn from(s: joybug_core::protocol_io::TypeSummary) -> Self {
        TypeSummaryData {
            name: s.name,
            size: s.size,
            kind: udt_kind_str(s.kind).to_string(),
            index: s.index,
            module_base: format!("0x{:X}", s.module_base),
            module_name: s.module_name,
            source: "pdb".to_string(),
        }
    }
}
