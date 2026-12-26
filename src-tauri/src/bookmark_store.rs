//! The session mutex protects the visible definitions; the store lock serializes
//! read/modify/replace across sessions (including two open on the same target).
//! Always take them in that order. Only the changed IDs are written back: a
//! session's snapshot may predate another session's edits or imports.

mod transfer;
#[cfg(test)]
mod tests;

use crate::error::{Error, Result};
use crate::state::{BookmarkInfo, SessionStateUI};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use tempfile::NamedTempFile;

pub(crate) use transfer::{read_transfer, Exported, Imported};

pub(crate) static STORE: LazyLock<BookmarkStore> = LazyLock::new(|| BookmarkStore {
    path: crate::data_dir::joybug_data_dir().join("bookmarks.json"),
    access: Mutex::new(()),
});

pub(crate) struct BookmarkStore {
    path: PathBuf,
    access: Mutex<()>,
}

type Targets = HashMap<String, Vec<BookmarkInfo>>;

fn file_error(path: &Path, error: impl std::fmt::Display) -> Error {
    Error::TargetOperation(format!("{}: {error}", path.display()))
}

fn directory(path: &Path) -> &Path {
    path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."))
}

fn stage_json(path: &Path, value: &impl serde::Serialize) -> io::Result<NamedTempFile> {
    let mut file = NamedTempFile::new_in(directory(path))?;
    {
        let mut writer = io::BufWriter::new(&mut file);
        serde_json::to_writer_pretty(&mut writer, value)?;
        writer.flush()?;
    }
    Ok(file)
}

pub(crate) fn load_bookmarks(key: &str) -> Vec<BookmarkInfo> {
    STORE.load(key).unwrap_or_else(|e| {
        // Opening a session is still possible, but no mutation is allowed to
        // replace an unreadable store with this empty display snapshot.
        tracing::error!("Failed to load bookmarks: {e}");
        Vec::new()
    })
}

pub(crate) fn hex(n: u64) -> String { format!("0x{n:X}") }

pub(crate) fn value_type_size(vt: &str) -> Option<usize> {
    match vt {
        "U8" => Some(1),
        "U16" => Some(2),
        "U32" | "F32" => Some(4),
        "U64" | "F64" => Some(8),
        _ => None,
    }
}

pub(crate) fn find<'a>(rows: &'a [BookmarkInfo], id: &str) -> Result<&'a BookmarkInfo> {
    rows.iter().find(|b| b.id == id)
        .ok_or_else(|| Error::InvalidParameter(format!("Bookmark {id} not found")))
}

/// A UUID can be deleted and reused by a peer's import. Metadata changes
/// don't retarget a freeze, but a new address, chain or scalar type does.
fn same_freeze_target(a: &BookmarkInfo, b: &BookmarkInfo) -> bool {
    a.kind == b.kind && a.module_name == b.module_name && a.module_offset == b.module_offset
        && a.raw_address == b.raw_address
        && a.pointer_offsets.as_deref().unwrap_or_default() == b.pointer_offsets.as_deref().unwrap_or_default()
        && a.value_type.as_deref().unwrap_or("U32") == b.value_type.as_deref().unwrap_or("U32")
}

impl BookmarkStore {
    fn read(&self) -> Result<Targets> {
        let bytes = match fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Targets::new()),
            Err(e) => return Err(file_error(&self.path, e)),
        };
        serde_json::from_slice(&bytes).map_err(|e| file_error(&self.path, e))
    }

    fn load(&self, key: &str) -> Result<Vec<BookmarkInfo>> {
        let _access = self.access.lock().unwrap();
        Ok(self.read()?.remove(key).unwrap_or_default())
    }

    /// Return the committed target rows, moving them out of the file map.
    fn update(&self, key: &str, edit: impl FnOnce(&mut Vec<BookmarkInfo>) -> Result<bool>) -> Result<Vec<BookmarkInfo>> {
        let _access = self.access.lock().unwrap();
        let mut targets = self.read()?;
        let rows = targets.entry(key.to_owned()).or_default();
        if edit(rows)? {
            if rows.is_empty() {
                targets.remove(key);
            }
            let save = || -> io::Result<()> {
                fs::create_dir_all(directory(&self.path))?;
                stage_json(&self.path, &targets)?.persist(&self.path)?;
                Ok(())
            };
            save().map_err(|e| file_error(&self.path, e))?;
        }
        Ok(targets.remove(key).unwrap_or_default())
    }

    pub(crate) fn add(&self, state: &mut SessionStateUI, row: BookmarkInfo) -> Result<()> {
        let mut rows = self.update(&state.target_store_key(), |rows| {
            rows.push(row);
            Ok(true)
        })?;
        state.bookmarks.push(rows.pop().unwrap());
        state.bookmark_revision += 1;
        Ok(())
    }

    /// Apply only the requested fields, leaving both unrelated disk changes
    /// and this session's private runtime freeze handles alone.
    pub(crate) fn edit(&self, state: &mut SessionStateUI, id: &str, edit: impl Fn(&mut BookmarkInfo)) -> Result<()> {
        let key = state.target_store_key().into_owned();
        let local = state.bookmarks.iter_mut().find(|b| b.id == id)
            .ok_or_else(|| Error::InvalidParameter(format!("Bookmark {id} not found")))?;
        self.update(&key, |rows| {
            let row = rows.iter_mut().find(|b| b.id == id && b.kind == local.kind)
                .ok_or_else(|| Error::InvalidParameter(format!("Bookmark {id} was removed or replaced")))?;
            edit(row);
            Ok(true)
        })?;
        edit(local);
        state.bookmark_revision += 1;
        Ok(())
    }

    /// An import may have replaced the row while the server was starting a
    /// freeze. The caller must release the new handle if we can't attach it.
    /// Reapplying an existing lock has no new value to persist.
    pub(crate) fn attach_freeze(
        &self, state: &mut SessionStateUI, source: &BookmarkInfo, handle: u64, value: Option<String>,
    ) -> Result<()> {
        let changed = || Error::InvalidSessionState(format!("Bookmark {} changed while freezing", source.id));
        let index = state.bookmarks.iter().position(|b| {
            b.id == source.id && b.freeze_id.is_none() && same_freeze_target(b, source)
                && b.locked == source.locked && b.locked_value == source.locked_value
        }).ok_or_else(changed)?;
        if let Some(value) = value {
            self.update(&state.target_store_key(), |rows| {
                let row = rows.iter_mut().find(|b| b.id == source.id && same_freeze_target(b, source))
                    .ok_or_else(changed)?;
                row.locked = true;
                row.locked_value = Some(value.clone());
                Ok(true)
            })?;
            state.bookmarks[index].locked = true;
            state.bookmarks[index].locked_value = Some(value);
            state.bookmark_revision += 1;
        }
        state.bookmarks[index].freeze_id = Some(handle);
        Ok(())
    }

    /// The live handle belongs to this session even if another session has
    /// removed the definition. Never recreate it or unlock a replacement.
    pub(crate) fn unlock(&self, state: &mut SessionStateUI, id: &str) -> Result<Option<u64>> {
        let index = state.bookmarks.iter().position(|b| b.id == id)
            .ok_or_else(|| Error::InvalidParameter(format!("Bookmark {id} not found")))?;
        let local = &state.bookmarks[index];
        if local.kind == "expression" {
            return Err(Error::InvalidParameter("Expression bookmarks cannot be frozen".into()));
        }
        let freeze_id = local.freeze_id;
        let rows = self.update(&state.target_store_key(), |rows| {
            let Some(row) = rows.iter_mut().find(|b| b.id == id) else { return Ok(false) };
            if !same_freeze_target(row, local) || !row.locked { return Ok(false); }
            row.locked = false;
            row.locked_value = None;
            Ok(true)
        })?;
        if let Some(row) = rows.into_iter().find(|b| b.id == id) {
            state.bookmarks[index] = row;
        } else {
            state.bookmarks.remove(index);
        }
        state.bookmark_revision += 1;
        Ok(freeze_id)
    }

    pub(crate) fn remove(&self, state: &mut SessionStateUI, ids: &[String]) -> Result<Vec<u64>> {
        let ids: HashSet<_> = ids.iter().map(String::as_str).collect();
        self.update(&state.target_store_key(), |rows| {
            let before = rows.len();
            rows.retain(|b| !ids.contains(b.id.as_str()));
            Ok(rows.len() != before)
        })?;
        let mut freezes = Vec::new();
        state.bookmarks.retain(|b| {
            if !ids.contains(b.id.as_str()) { return true; }
            freezes.extend(b.freeze_id);
            false
        });
        state.bookmark_revision += 1;
        Ok(freezes)
    }

    pub(crate) fn save_expression(&self, state: &mut SessionStateUI, id: Option<&str>, expression: &str) -> Result<()> {
        let expression = expression.trim();
        if expression.is_empty() {
            return Err(Error::InvalidParameter("Expression is required".into()));
        }
        if let Some(id) = id {
            if find(&state.bookmarks, id)?.kind != "expression" {
                return Err(Error::InvalidParameter("Not an expression bookmark".into()));
            }
            self.edit(state, id, |b| b.expression = Some(expression.into()))
        } else {
            self.add(state, BookmarkInfo {
                id: uuid::Uuid::new_v4().to_string(),
                kind: "expression".into(),
                expression: Some(expression.into()),
                ..Default::default()
            })
        }
    }
}
