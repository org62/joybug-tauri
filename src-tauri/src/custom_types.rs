//! User-defined types: model, persistence, a small C-like parser, and a resolver
//! that turns a definition into the same `TypeLayoutData` shape the PDB types use,
//! so custom and PDB types render and overlay through one UI path.

mod header;
#[cfg(test)]
mod tests;

use crate::commands::types::{
    TypeClassData, TypeEnumValueData, TypeLayoutData, TypeMemberData, TypeRefData,
};
use crate::error::Error;
use crate::error::Result as AppResult;
use header::{FieldType, MAX_DEPTH};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

/// One field of a user-defined type.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
pub struct CustomFieldDef {
    pub name: String,
    /// Type expression: a primitive alias or a PDB/custom type name, with optional
    /// trailing `*` (pointer) and `[N]` (array). e.g. `u32`, `void*`, `wchar_t[16]`,
    /// `_LIST_ENTRY`.
    pub type_expr: String,
    /// Explicit byte offset; when `None` the field is packed sequentially with
    /// natural alignment.
    #[serde(default)]
    pub offset: Option<u32>,
    #[serde(default)]
    pub comment: Option<String>,
}

/// A user-defined struct, union or imported enum.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
pub struct CustomTypeDef {
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub fields: Vec<CustomFieldDef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enum_values: Option<Vec<TypeEnumValueData>>,
    /// `false` = struct (sequential offsets), `true` = union (all fields at 0).
    #[serde(default)]
    pub is_union: bool,
    /// Explicit total size; `None` = computed from fields.
    #[serde(default)]
    pub size: Option<u32>,
    #[serde(default)]
    pub comment: Option<String>,
}

// -------------------------------------------------------------------------
// Persistence (app-global — a definition is reusable across sessions)
// -------------------------------------------------------------------------

const CUSTOM_TYPES_FILE: &str = "custom_types.json";

pub static STORE: LazyLock<CustomStore> =
    LazyLock::new(|| CustomStore::new(crate::data_dir::joybug_data_dir()));

pub struct CustomStore {
    path: PathBuf,
    cache: Mutex<Option<Arc<Vec<CustomTypeDef>>>>,
}

#[derive(serde::Serialize, Debug)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum HeaderImportOutcome {
    Imported {
        added: usize,
        replaced: usize,
    },
    Conflicts {
        names: Vec<String>,
        confirmation: String,
    },
}

impl CustomStore {
    fn new(dir: PathBuf) -> Self {
        Self {
            path: dir.join(CUSTOM_TYPES_FILE),
            cache: Mutex::new(None),
        }
    }

    fn read(&self) -> AppResult<Vec<CustomTypeDef>> {
        let bytes = match std::fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(self.error(e)),
        };
        serde_json::from_slice(&bytes).map_err(|e| self.error(e))
    }

    fn error(&self, e: impl std::fmt::Display) -> Error {
        Error::TargetOperation(format!("{}: {e}", self.path.display()))
    }

    pub fn load(&self) -> AppResult<Arc<Vec<CustomTypeDef>>> {
        let mut cache = self.cache.lock().unwrap();
        if let Some(snapshot) = &*cache {
            return Ok(Arc::clone(snapshot));
        }
        let snapshot = Arc::new(self.read()?);
        *cache = Some(Arc::clone(&snapshot));
        Ok(snapshot)
    }

    /// Reads use cheap snapshots. Each mutation starts from disk under the same
    /// lock, so a changed or unreadable file cannot be overwritten from cache.
    fn update<T>(
        &self,
        edit: impl FnOnce(&mut Vec<CustomTypeDef>) -> AppResult<(T, bool)>,
    ) -> AppResult<T> {
        let mut cache = self.cache.lock().unwrap();
        let mut candidate = self.read()?;
        let (outcome, changed) = edit(&mut candidate)?;
        if changed {
            self.persist(&candidate).map_err(|e| self.error(e))?;
            *cache = Some(Arc::new(candidate));
        }
        Ok(outcome)
    }

    fn persist(&self, candidate: &[CustomTypeDef]) -> io::Result<()> {
        let dir = self.path.parent().unwrap();
        std::fs::create_dir_all(dir)?;
        let mut file = tempfile::NamedTempFile::new_in(dir)?;
        {
            let mut writer = io::BufWriter::new(&mut file);
            serde_json::to_writer_pretty(&mut writer, candidate)?;
            writer.flush()?;
        }
        file.persist(&self.path)?;
        Ok(())
    }

    pub fn save(&self, mut def: CustomTypeDef) -> AppResult<CustomTypeDef> {
        if def.name.trim().is_empty() {
            return Err(Error::InvalidParameter("Type name is required".into()));
        }
        if def.enum_values.is_some() {
            return Err(Error::InvalidParameter(
                "Use Import Header to replace an enum".into(),
            ));
        }
        if def.id.trim().is_empty() {
            def.id = uuid::Uuid::new_v4().to_string();
        }
        self.update(move |types| {
            match types.iter_mut().find(|c| c.id == def.id) {
                Some(old) => *old = def.clone(),
                None => types.push(def.clone()),
            }
            Ok((def, true))
        })
    }

    pub fn delete(&self, id: &str) -> AppResult<()> {
        self.update(|types| {
            let before = types.len();
            types.retain(|c| c.id != id);
            Ok(((), types.len() != before))
        })
    }

    pub fn import(
        &self,
        path: &Path,
        confirmation: Option<&str>,
    ) -> AppResult<HeaderImportOutcome> {
        let mut text = String::new();
        std::fs::File::open(path)
            .and_then(|f| {
                f.take(header::MAX_BYTES as u64 + 1)
                    .read_to_string(&mut text)
            })
            .map_err(|e| Error::InvalidParameter(format!("{}: {e}", path.display())))?;
        let defs = header::parse_header(&text)
            .map_err(|e| Error::InvalidParameter(format!("{}: {e}", path.display())))?;
        self.update(move |types| {
            let incoming: HashSet<_> = defs.iter().map(|d| d.name.as_str()).collect();
            let mut conflicts = std::collections::BTreeMap::new();
            for (i, saved) in types.iter().enumerate() {
                if incoming.contains(saved.name.as_str())
                    && conflicts.insert(saved.name.clone(), i).is_some()
                {
                    return Err(Error::InvalidParameter(format!(
                        "Multiple saved types named '{}'; remove duplicates before importing",
                        saved.name
                    )));
                }
            }
            if !conflicts.is_empty() || confirmation.is_some() {
                let mut digest = Sha256::new();
                let mut add = |bytes: &[u8]| {
                    digest.update((bytes.len() as u64).to_le_bytes());
                    digest.update(bytes);
                };
                add(text.as_bytes());
                for &i in conflicts.values() {
                    add(&serde_json::to_vec(&types[i]).map_err(|e| self.error(e))?);
                }
                let token = format!("{:x}", digest.finalize());
                if confirmation != Some(&token) {
                    if conflicts.is_empty() {
                        return Err(Error::InvalidParameter(
                            "Header or saved types changed. Import again to review.".into(),
                        ));
                    }
                    return Ok((
                        HeaderImportOutcome::Conflicts {
                            names: conflicts.into_keys().collect(),
                            confirmation: token,
                        },
                        false,
                    ));
                }
            }
            let replaced = conflicts.len();
            let added = defs.len() - replaced;
            for mut def in defs {
                if let Some(&i) = conflicts.get(&def.name) {
                    def.id = std::mem::take(&mut types[i].id);
                    types[i] = def;
                } else {
                    def.id = uuid::Uuid::new_v4().to_string();
                    types.push(def);
                }
            }
            Ok((HeaderImportOutcome::Imported { added, replaced }, true))
        })
    }
}

// -------------------------------------------------------------------------
// Type-expression parsing
// -------------------------------------------------------------------------

impl CustomTypeDef {
    pub fn kind(&self) -> &'static str {
        if self.enum_values.is_some() {
            "enum"
        } else if self.is_union {
            "union"
        } else {
            "struct"
        }
    }
}

/// Resolve a primitive alias to a leaf `TypeRefData`. Case-insensitive; accepts C,
/// stdint, and Windows names.
fn primitive_ref(base: &str) -> Option<TypeRefData> {
    let key = base.trim().to_lowercase();
    let key = key.as_str();
    let (name, size, class): (&str, u32, TypeClassData) = match key {
        "void" => ("void", 0, TypeClassData::Void),
        "bool" | "boolean" | "_bool" => ("bool", 1, TypeClassData::Bool),
        "char" | "int8" | "int8_t" | "i8" | "__int8" | "signed char" => {
            ("char", 1, TypeClassData::Char)
        }
        "u8" | "uint8" | "uint8_t" | "byte" | "uchar" | "unsigned char" | "unsigned __int8" => {
            ("unsigned char", 1, TypeClassData::UInt)
        }
        "wchar" | "wchar_t" | "wchar16" | "char16_t" => ("wchar_t", 2, TypeClassData::WChar),
        "i16" | "int16" | "int16_t" | "short" | "short int" | "signed short"
        | "signed short int" | "__int16" => ("short", 2, TypeClassData::Int),
        "u16" | "uint16" | "uint16_t" | "word" | "ushort" | "unsigned short"
        | "unsigned short int" | "unsigned __int16" => ("unsigned short", 2, TypeClassData::UInt),
        "i32" | "int32" | "int32_t" | "int" | "long" | "long int" | "__int32" | "long32"
        | "signed" | "signed int" | "signed long" | "signed long int" => {
            ("int", 4, TypeClassData::Int)
        }
        "u32" | "uint32" | "uint32_t" | "dword" | "uint" | "unsigned" | "unsigned int"
        | "unsigned long" | "unsigned long int" | "unsigned __int32" | "ulong" | "ulong32" => {
            ("unsigned long", 4, TypeClassData::UInt)
        }
        "i64"
        | "int64"
        | "int64_t"
        | "__int64"
        | "longlong"
        | "long long"
        | "quad"
        | "long long int"
        | "signed long long"
        | "signed long long int"
        | "intptr_t"
        | "ptrdiff_t"
        | "intmax_t" => ("__int64", 8, TypeClassData::Int),
        "u64"
        | "uint64"
        | "uint64_t"
        | "qword"
        | "ulonglong"
        | "unsigned long long"
        | "unsigned long long int"
        | "unsigned __int64"
        | "uintmax_t"
        | "ulong64"
        | "size_t"
        | "uintptr_t" => ("unsigned __int64", 8, TypeClassData::UInt),
        "f32" | "float" => ("float", 4, TypeClassData::Float),
        "f64" | "double" | "long double" => ("double", 8, TypeClassData::Float),
        "ptr" | "pointer" | "pvoid" | "lpvoid" | "handle" | "hmodule" | "hwnd" => {
            // A bare pointer type: model as void* (size handled by caller as pointer).
            return Some(TypeRefData {
                name: "void *".to_string(),
                size: 8,
                class: TypeClassData::Pointer {
                    pointee: Box::new(TypeRefData {
                        name: "void".to_string(),
                        size: 0,
                        class: TypeClassData::Void,
                    }),
                },
            });
        }
        _ => return None,
    };
    Some(TypeRefData {
        name: name.to_string(),
        size,
        class,
    })
}

/// A named-type lookup result: the ref plus, for PDB types, the module base needed
/// to expand the nested type by index.
#[derive(Clone)]
pub struct ResolvedNamed {
    pub type_ref: TypeRefData,
    pub module_base: Option<String>,
}

#[derive(Clone, Copy)]
struct Metrics {
    size: u32,
    align: u32,
    depth: usize,
}

fn align_up(n: u32, align: u32) -> Option<u32> {
    n.checked_add((align - n % align) % align)
}

struct Frame<'a> {
    def: &'a CustomTypeDef,
    next: usize,
    cursor: u32,
    budget: usize,
    metrics: Metrics,
}

impl<'a> Frame<'a> {
    fn new(def: &'a CustomTypeDef) -> Self {
        let (size, align) = if def.enum_values.is_some() {
            (4, 4)
        } else {
            (0, 1)
        };
        Self {
            def,
            next: 0,
            cursor: 0,
            budget: 32 * 1024 * 1024,
            metrics: Metrics {
                size,
                align,
                depth: 1,
            },
        }
    }

    fn place(&mut self, field: &CustomFieldDef, child: Metrics) -> Option<u32> {
        let m = &mut self.metrics;
        m.depth = m.depth.max(child.depth + 1);
        m.align = m.align.max(child.align);
        let start = if self.def.is_union { 0 } else { self.cursor };
        let offset = match field.offset {
            Some(n) => n,
            None => align_up(start, child.align)?,
        };
        self.cursor = offset.checked_add(child.size)?;
        m.size = m.size.max(self.cursor);
        self.next += 1;
        Some(offset)
    }
}

/// A resolution pass visits only by-value dependencies. Summaries and validation
/// need metrics only; materialize nested DTOs only for the requested Inspect root.
pub struct Layouts<'a, 'p> {
    defs: HashMap<&'a str, &'a CustomTypeDef>,
    // Manual records can share names. Identity, not the lookup key, determines
    // which definition has been sized during this immutable snapshot.
    sizes: HashMap<*const CustomTypeDef, Metrics>,
    strict: bool,
    pdb: &'p mut dyn FnMut(&str) -> Option<ResolvedNamed>,
    pdb_cache: HashMap<String, Option<ResolvedNamed>>,
}

impl<'a, 'p> Layouts<'a, 'p> {
    pub fn new(
        defs: &'a [CustomTypeDef],
        strict: bool,
        pdb: &'p mut dyn FnMut(&str) -> Option<ResolvedNamed>,
    ) -> Self {
        let mut index = HashMap::new();
        for def in defs {
            index.entry(def.name.as_str()).or_insert(def);
        }
        Self {
            defs: index,
            sizes: HashMap::new(),
            strict,
            pdb,
            pdb_cache: HashMap::new(),
        }
    }

    pub fn size(&mut self, def: &'a CustomTypeDef) -> Result<u32, String> {
        if let Some(m) = self.sizes.get(&std::ptr::from_ref(def)) {
            return Ok(m.size);
        }
        self.compute(def, None)
    }

    pub fn layout(&mut self, def: &'a CustomTypeDef) -> Result<TypeLayoutData, String> {
        let mut members = Vec::new();
        let size = self.compute(def, Some(&mut members))?;
        Ok(TypeLayoutData {
            name: def.name.clone(),
            size,
            kind: def.kind().into(),
            index: 0,
            module_base: "0x0".into(),
            members,
            enum_values: def.enum_values.clone().unwrap_or_default(),
            source: "custom".into(),
        })
    }

    fn custom(&self, ty: &FieldType) -> Option<&'a CustomTypeDef> {
        if let Some((_, tag)) = ty.tag() {
            return self.defs.get(tag).copied();
        }
        // Bare primitive spellings retain their meaning even when another
        // import or manual save adds a same-name custom record.
        let def = self.defs.get(ty.base.as_str())?;
        primitive_ref(&ty.base).is_none().then_some(*def)
    }

    fn compute(
        &mut self,
        root: &'a CustomTypeDef,
        mut members: Option<&mut Vec<TypeMemberData>>,
    ) -> Result<u32, String> {
        let mut stack = vec![Frame::new(root)];
        let mut visiting = HashSet::from([std::ptr::from_ref(root)]);
        while let Some(frame) = stack.last_mut() {
            let def = frame.def;
            let Some(field) = def.fields.get(frame.next) else {
                let mut m = frame.metrics;
                m.size = match def.size {
                    Some(size) if def.enum_values.is_none() => size,
                    _ => align_up(m.size, m.align)
                        .ok_or_else(|| format!("{}: size overflow", def.name))?,
                };
                self.sizes.insert(std::ptr::from_ref(def), m);
                visiting.remove(&std::ptr::from_ref(def));
                stack.pop();
                if stack.is_empty() {
                    return Ok(m.size);
                }
                continue;
            };
            let context = |why: &str| format!("{}.{}: {why}", def.name, field.name);
            let ty = match FieldType::parse(&field.type_expr) {
                Ok(ty) => ty,
                Err(_) if !self.strict => FieldType {
                    base: field.type_expr.trim().into(),
                    ..Default::default()
                },
                Err(e) => return Err(context(&e.to_string())),
            };
            if ty.pointers == 0 && ty.callback.is_none() {
                if let Some(dep) = self.custom(&ty) {
                    if !self.sizes.contains_key(&std::ptr::from_ref(dep)) {
                        if !visiting.insert(std::ptr::from_ref(dep)) {
                            return Err(context("by-value cycle"));
                        }
                        if visiting.len() > MAX_DEPTH {
                            return Err(context("dependency depth exceeds 128"));
                        }
                        stack.push(Frame::new(dep));
                        continue;
                    }
                }
            }
            // Each nested DTO owns a display name, not just a pointer to its
            // predecessor. Charge a conservative upper bound before wrapping.
            let levels = 1 + ty.pointers + ty.dimensions.len();
            let cost = levels.saturating_mul(192 + field.type_expr.len() + levels);
            frame.budget = frame
                .budget
                .checked_sub(cost)
                .ok_or_else(|| context("expanded layout too large"))?;
            let emit = members.is_some() && std::ptr::eq(def, root);
            let (metrics, named) = self.resolve(&ty, emit).map_err(|e| context(&e))?;
            if metrics.depth >= MAX_DEPTH {
                return Err(context("dependency depth exceeds 128"));
            }
            let offset = frame
                .place(field, metrics)
                .ok_or_else(|| context("offset overflow"))?;
            if let (Some(out), Some(named)) = (members.as_deref_mut(), named) {
                out.push(TypeMemberData {
                    name: field.name.clone(),
                    offset,
                    type_ref: named.type_ref,
                    module_base: named.module_base,
                    bit_length: None,
                    bit_position: None,
                });
            }
        }
        unreachable!()
    }

    fn field_size(&mut self, ty: &FieldType) -> Result<u32, String> {
        self.resolve(ty, false).map(|(m, _)| m.size)
    }

    fn resolve(
        &mut self,
        ty: &FieldType,
        emit: bool,
    ) -> Result<(Metrics, Option<ResolvedNamed>), String> {
        let indirect = ty.pointers > 0 || ty.callback.is_some();
        let mut metrics = Metrics {
            size: 8,
            align: 8,
            depth: 0,
        };
        if indirect && !emit {
            return Ok((array_metrics(metrics, ty)?, None));
        }
        let name = ty.tag().map_or(ty.base.as_str(), |(_, n)| n);
        let mut module_base = None;
        let mut leaf = if ty.callback.is_some() {
            TypeRefData {
                name: "code".into(),
                size: 0,
                class: TypeClassData::Unknown,
            }
        } else if let Some(def) = self.custom(ty) {
            if !indirect {
                metrics = self.sizes[&std::ptr::from_ref(def)];
            }
            TypeRefData {
                name: name.into(),
                size: if indirect { 0 } else { metrics.size },
                class: if def.enum_values.is_some() {
                    TypeClassData::Enum { index: 0 }
                } else {
                    TypeClassData::Udt { index: 0 }
                },
            }
        } else {
            let leaf = if let Some(primitive) = primitive_ref(&ty.base) {
                primitive
            } else if self.strict {
                return Err(format!("unresolved type {name}"));
            } else {
                if !self.pdb_cache.contains_key(name) {
                    self.pdb_cache.insert(name.to_owned(), (self.pdb)(name));
                }
                match self.pdb_cache[name].clone() {
                    Some(named) => {
                        module_base = named.module_base;
                        named.type_ref
                    }
                    None => TypeRefData {
                        name: name.into(),
                        size: 0,
                        class: TypeClassData::Unknown,
                    },
                }
            };
            if !indirect {
                if self.strict && leaf.size == 0 {
                    return Err(format!("incomplete type {name}"));
                }
                metrics.size = leaf.size;
                metrics.align = leaf.size.clamp(1, 8);
            }
            leaf
        };
        metrics = array_metrics(metrics, ty)?;
        if !emit {
            return Ok((metrics, None));
        }
        if ty.callback.is_some() {
            leaf = TypeRefData {
                name: ty.spelling(),
                size: 8,
                class: TypeClassData::Pointer {
                    pointee: Box::new(leaf),
                },
            };
        } else {
            for _ in 0..ty.pointers {
                leaf = TypeRefData {
                    name: format!("{} *", leaf.name),
                    size: 8,
                    class: TypeClassData::Pointer {
                        pointee: Box::new(leaf),
                    },
                };
            }
        }
        let mut suffix = String::new();
        let base_len = leaf.name.len();
        for &count in ty.dimensions.iter().rev() {
            suffix.insert_str(0, &format!("[{count}]"));
            leaf = TypeRefData {
                name: format!("{}{suffix}", &leaf.name[..base_len]),
                size: leaf.size * count,
                class: TypeClassData::Array {
                    element: Box::new(leaf),
                    count,
                },
            };
        }
        Ok((
            metrics,
            Some(ResolvedNamed {
                type_ref: leaf,
                module_base,
            }),
        ))
    }
}

fn array_metrics(mut m: Metrics, ty: &FieldType) -> Result<Metrics, String> {
    for &count in &ty.dimensions {
        m.size = m.size.checked_mul(count).ok_or("array size overflow")?;
    }
    Ok(m)
}

// -------------------------------------------------------------------------
// C-like struct text parser
// -------------------------------------------------------------------------

/// Pasting produces one unsaved draft. Its PDB references need not resolve yet.
pub fn parse_c_struct(text: &str) -> Result<CustomTypeDef, String> {
    header::parse_draft(text).map_err(|e| e.to_string())
}
