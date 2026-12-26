//! Portable definitions deliberately use their own schema: no process state,
//! target key, locks, or JSON numbers for addresses can cross this boundary.
use super::{directory, file_error, hex, same_freeze_target, stage_json, BookmarkStore};
use crate::error::{Error, Result};
use crate::state::{BookmarkInfo, SessionStateUI};
use serde::{Deserialize, Serialize};
use std::collections::{hash_map::Entry, HashMap};
use std::fs;
use std::io;
use std::path::Path;
use uuid::Uuid;

const FORMAT: &str = "joybug-bookmarks";
const VERSION: u64 = 1;

#[derive(Debug, Serialize)]
pub struct Imported {
    pub imported: usize,
    pub skipped: usize,
}

#[derive(Debug, Serialize)]
pub struct Exported {
    pub exported: usize,
}

#[derive(Deserialize, Serialize)]
struct Envelope<T> {
    format: String,
    version: u64,
    bookmarks: Vec<T>,
}

#[derive(Deserialize, Serialize)]
struct Definition {
    id: String,
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    comment: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    group: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expression: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    module_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    module_offset: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    raw_address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    value_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pointer_offsets: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    base_symbol: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    asm_text: Option<String>,
}

fn parse_hex(s: &str, field: &'static str) -> std::result::Result<u64, String> {
    s.strip_prefix("0x").or_else(|| s.strip_prefix("0X"))
        .filter(|digits| digits.as_bytes().iter().all(u8::is_ascii_hexdigit))
        .and_then(|digits| u64::from_str_radix(digits, 16).ok())
        .ok_or_else(|| format!("Invalid {field}: expected a 0x-prefixed 64-bit hexadecimal string"))
}

impl From<BookmarkInfo> for Definition {
    fn from(mut row: BookmarkInfo) -> Self {
        // Older add commands allowed these defaults to be implicit.
        if matches!(row.kind.as_str(), "value" | "pointer") {
            row.value_type.get_or_insert_with(|| "U32".into());
        }
        if row.kind == "pointer" {
            row.pointer_offsets.get_or_insert_with(Vec::new);
        }
        Self {
            id: row.id, kind: row.kind, name: row.name, comment: row.comment, group: row.group,
            expression: row.expression, module_name: row.module_name,
            module_offset: row.module_offset.map(hex), raw_address: row.raw_address,
            value_type: row.value_type,
            pointer_offsets: row.pointer_offsets.map(|values| values.into_iter().map(hex).collect()),
            base_symbol: row.base_symbol, asm_text: row.asm_text,
        }
    }
}

impl Definition {
    fn into_bookmark(self) -> std::result::Result<BookmarkInfo, String> {
        let id = Uuid::parse_str(&self.id).map_err(|_| "Invalid UUID")?.to_string();
        let mut row = BookmarkInfo {
            id, kind: self.kind, name: self.name, comment: self.comment, group: self.group,
            ..Default::default()
        };
        match row.kind.as_str() {
            "expression" => {
                if self.module_name.is_some() || self.module_offset.is_some() || self.raw_address.is_some()
                    || self.value_type.is_some() || self.pointer_offsets.is_some()
                    || self.base_symbol.is_some() || self.asm_text.is_some()
                {
                    return Err("Expression bookmarks cannot have an address, scalar type, pointer chain or instruction".into());
                }
                let source = self.expression.as_deref().map(str::trim).filter(|s| !s.is_empty())
                    .ok_or("Expression is required")?;
                row.expression = Some(source.into());
                return Ok(row);
            }
            "value" | "pointer" | "code" => {}
            _ => return Err(format!("Unknown bookmark kind '{}'", row.kind)),
        }
        if self.expression.is_some() {
            return Err("Only expression bookmarks can specify expression".into());
        }
        match (self.module_name, self.module_offset, self.raw_address) {
            (Some(module), Some(offset), None) if !module.trim().is_empty() => {
                row.module_name = Some(module);
                row.module_offset = Some(parse_hex(&offset, "module_offset")?);
            }
            (None, None, Some(address)) => row.raw_address = Some(hex(parse_hex(&address, "raw_address")?)),
            _ => return Err("Expected either module_name and module_offset or raw_address".into()),
        }
        if row.kind == "pointer" {
            let offsets = self.pointer_offsets.ok_or("Missing pointer_offsets")?;
            row.pointer_offsets = Some(offsets.iter().map(|s| parse_hex(s, "pointer_offsets"))
                .collect::<std::result::Result<_, _>>()?);
            row.base_symbol = self.base_symbol;
        } else if self.pointer_offsets.is_some() || self.base_symbol.is_some() {
            return Err("Only pointer bookmarks can specify pointer_offsets or base_symbol".into());
        }
        if row.kind == "code" {
            if self.value_type.is_some() { return Err("Code bookmarks have no scalar type".into()); }
            row.asm_text = self.asm_text;
        } else {
            if self.asm_text.is_some() { return Err("Only code bookmarks can specify asm_text".into()); }
            let vt = self.value_type.ok_or("Missing value_type")?;
            if super::value_type_size(&vt).is_none() { return Err(format!("Invalid value_type '{vt}'")); }
            row.value_type = Some(vt);
        }
        Ok(row)
    }
}

pub(crate) fn read_transfer(path: &Path) -> Result<Vec<BookmarkInfo>> {
    let bytes = fs::read(path).map_err(|e| file_error(path, e))?;
    let envelope: Envelope<serde_json::Value> = serde_json::from_slice(&bytes)
        .map_err(|e| Error::InvalidParameter(format!("Invalid bookmark file: {e}")))?;
    if envelope.format != FORMAT || envelope.version != VERSION {
        return Err(Error::InvalidParameter("Unsupported bookmark file format or version".into()));
    }
    envelope.bookmarks.into_iter().enumerate().map(|(i, row)| {
        serde_json::from_value::<Definition>(row).map_err(|e| e.to_string())
            .and_then(Definition::into_bookmark)
            .map_err(|e| Error::InvalidParameter(format!("Bookmark row {}: {e}", i + 1)))
    }).collect()
}

pub(crate) struct StagedExport {
    file: tempfile::NamedTempFile,
    count: usize,
}

impl StagedExport {
    pub(crate) fn publish(self, path: &Path, overwrite: bool) -> Result<Exported> {
        if overwrite {
            self.file.persist(path).map_err(|e| file_error(path, e))?;
        } else {
            self.file.persist_noclobber(path).map_err(|e| {
                if e.error.kind() == io::ErrorKind::AlreadyExists {
                    Error::TargetOperation("File already exists".into())
                } else {
                    file_error(path, e)
                }
            })?;
        }
        Ok(Exported { exported: self.count })
    }
}

/// Canonicalize the parent even when this is the very first bookmark file.
fn destination(path: &Path) -> Result<std::path::PathBuf> {
    let name = path.file_name().ok_or_else(|| Error::InvalidParameter("A file path is required".into()))?;
    Ok(directory(path).canonicalize().map_err(|e| file_error(path, e))?.join(name))
}

impl BookmarkStore {
    pub(crate) fn prepare_export(&self, key: &str, path: &Path) -> Result<StagedExport> {
        let output = destination(path)?;
        if let Ok(internal) = destination(&self.path) {
            if output == internal
                || (cfg!(windows) && output.as_os_str().eq_ignore_ascii_case(internal.as_os_str()))
                || self.path.canonicalize().is_ok_and(|p| path.canonicalize().is_ok_and(|q| q == p))
            {
                return Err(Error::InvalidParameter("Cannot export over the internal bookmark store".into()));
            }
        }
        let rows = self.load(key)?;
        let count = rows.len();
        let envelope = Envelope {
            format: FORMAT.into(), version: VERSION,
            bookmarks: rows.into_iter().map(Definition::from).collect(),
        };
        let file = stage_json(path, &envelope).map_err(|e| file_error(path, e))?;
        Ok(StagedExport { file, count })
    }

    pub(crate) fn import(&self, state: &mut SessionStateUI, incoming: Vec<BookmarkInfo>) -> Result<Imported> {
        let total = incoming.len();
        let mut imported = 0;
        let mut active = Vec::new();
        let mut rows = self.update(&state.target_store_key(), |rows| {
            // Only persisted UUIDs are present at the destination. A local
            // snapshot may still contain definitions deleted by another session.
            let stored_id = |row: &BookmarkInfo| Uuid::parse_str(&row.id)
                .map_err(|_| Error::InvalidParameter("Invalid UUID in stored bookmarks".into()));
            let mut positions = HashMap::with_capacity(rows.len() + total);
            for (index, row) in rows.iter().enumerate() {
                positions.insert(stored_id(row)?, index);
            }
            // Check before appending: a newly imported row must never inherit
            // a live handle, even if it restores exactly the old definition.
            for (index, local) in state.bookmarks.iter().enumerate() {
                if local.freeze_id.is_none() { continue; }
                let Some(&dest) = positions.get(&stored_id(local)?)
                    .filter(|&&dest| same_freeze_target(local, &rows[dest]))
                else {
                    return Err(Error::InvalidSessionState(format!(
                        "Frozen bookmark {} was removed or replaced. Unlock it before importing.", local.id
                    )));
                };
                active.push((index, dest));
            }
            for row in incoming {
                let id = Uuid::parse_str(&row.id).expect("validated transfer UUID");
                if let Entry::Vacant(entry) = positions.entry(id) {
                    entry.insert(rows.len());
                    rows.push(row);
                    imported += 1;
                }
            }
            Ok(imported != 0)
        })?;
        // Overlay this session's live locks only after persistence, so a peer's
        // changes to the saved lock state are never overwritten by an import.
        for (index, dest) in active {
            let local = &mut state.bookmarks[index];
            rows[dest].locked = local.locked;
            rows[dest].locked_value = local.locked_value.take();
            rows[dest].freeze_id = local.freeze_id;
        }
        state.bookmarks = rows;
        state.bookmark_revision += 1;
        Ok(Imported { imported, skipped: total - imported })
    }
}
