//! Type-system commands: read PDB struct/enum layouts and manage user-defined types.
//!
//! PDB type queries are read-only and static, so — like `get_session_symbol_status`
//! — they run purely over the pooled OOB client and work while Running, Paused, or
//! non-invasively Open. Custom types are app-global definitions persisted to disk and
//! resolved into the same `TypeLayoutData` shape so both render through one UI path.

use crate::commands::types::{TypeClassData, TypeLayoutData, TypeRefData, TypeSummaryData};
use crate::custom_types::{
    self, CustomTypeDef, HeaderImportOutcome, Layouts, ResolvedNamed, STORE,
};
use crate::error::{Error, Result};
use crate::state::SessionStatesMap;
use joybug_core::protocol::NtBlockKind;
use joybug_core::protocol_io::UdtKind;
use tauri::{Manager, State};
use tracing::warn;

// -------------------------------------------------------------------------
// PDB types
// -------------------------------------------------------------------------

/// A broken custom file must block writes, not unrelated symbol queries.
fn inspect_customs() -> std::sync::Arc<Vec<CustomTypeDef>> {
    STORE.load().unwrap_or_else(|e| {
        warn!("Cannot read custom types: {e}");
        Default::default()
    })
}

/// List type summaries: user-defined types first, then UDT/enum summaries from
/// loaded module PDBs. `module_base = None` searches all loaded modules; `filter`
/// is a case-insensitive name substring. Custom types are app-global and listed
/// even when the session/PDB path is unavailable.
#[tauri::command]
pub fn list_session_types(
    session_id: String,
    module_base: Option<String>,
    filter: Option<String>,
    max_results: Option<usize>,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
) -> Result<Vec<TypeSummaryData>> {
    let filter_lc = filter.as_deref().unwrap_or("").to_lowercase();
    let customs = inspect_customs();
    let mut offline = |_: &str| None;
    let mut layouts = Layouts::new(&customs, false, &mut offline);
    let mut out: Vec<TypeSummaryData> = customs
        .iter()
        .filter(|c| filter_lc.is_empty() || c.name.to_lowercase().contains(&filter_lc))
        .map(|c| TypeSummaryData {
            name: c.name.clone(),
            // Manual PDB references remain unknown offline. A broken manual
            // definition must not hide other search results.
            size: layouts.size(c).unwrap_or(0),
            kind: c.kind().into(),
            index: 0,
            module_base: "0x0".to_string(),
            module_name: "(custom)".to_string(),
            source: "custom".to_string(),
        })
        .collect();

    let session_arc = match super::get_session_arc(&session_id, &session_states) {
        Ok(arc) => arc,
        Err(_) => return Ok(out),
    };
    let base = module_base
        .as_deref()
        .map(|s| super::parse_hex_u64(s, "module base"))
        .transpose()?;
    let max = max_results.unwrap_or(5000);
    let result = super::with_oob_client(&session_arc, &session_id, &oob_pool, move |oob, pid| {
        oob.list_types(pid, base, filter.as_deref(), max)
    });
    match super::flatten_oob(result) {
        Ok(types) => out.extend(types.into_iter().map(Into::<TypeSummaryData>::into)),
        Err(e) => warn!(
            "list_session_types failed for session {}: {}",
            session_id, e
        ),
    }
    Ok(out)
}

/// Resolve a named type's layout. Checks user-defined types first, then module PDBs
/// (`module_base = None` searches all modules).
#[tauri::command]
pub fn get_session_type(
    session_id: String,
    run_id: Option<u64>,
    name: String,
    module_base: Option<String>,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
) -> Result<Option<TypeLayoutData>> {
    // User-defined types shadow PDB types of the same name.
    let customs = inspect_customs();
    if let Some(def) = customs.iter().find(|c| c.name == name) {
        return resolve_custom_def(def, &customs, &session_id, &session_states, &oob_pool, run_id)
            .map(Some);
    }

    let base = module_base
        .as_deref()
        .map(|s| super::parse_hex_u64(s, "module base"))
        .transpose()?;
    let result = super::with_live_query(&session_id, &session_states, &oob_pool, run_id, |oob, pid| {
        oob.get_type(pid, base, &name)
    });
    match super::flatten_oob(result) {
        Ok(layout) => Ok(layout.map(Into::into)),
        Err(e) => Err(Error::InternalCommunication(e)),
    }
}

/// A known NT block address may not have a matching symbol layout.
#[derive(serde::Serialize)]
pub struct NtBlockOverlayData {
    pub address: Option<String>,
    pub layout: Option<TypeLayoutData>,
}

#[tauri::command]
pub async fn get_session_nt_block_overlay(
    session_id: String,
    kind: NtBlockKind,
    session_states: State<'_, SessionStatesMap>,
    app_handle: tauri::AppHandle,
) -> Result<NtBlockOverlayData> {
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    let tid_hint = {
        let state = session_arc.lock().unwrap();
        if state.linux_guest.is_some() {
            return Err(Error::InvalidSessionState(
                "NT overlays are unavailable on Linux guests".into(),
            ));
        }
        state.current_event.as_ref().map(|ev| ev.tid())
    };
    super::run_blocking(move || {
        let pool = app_handle.state::<super::OobPool>();
        let result =
            super::with_oob_snapshot_client(&session_arc, &session_id, &pool, |client, pid| {
                client.get_nt_block_overlay(pid, tid_hint, kind)
            });
        let (address, layout) = super::flatten_oob(result).map_err(Error::InternalCommunication)?;
        Ok(NtBlockOverlayData {
            address: address.map(|a| format!("0x{a:X}")),
            layout: layout.map(Into::into),
        })
    })
    .await
}

/// Resolve a type by its TPI index within a specific module (nested expansion).
#[tauri::command]
pub fn get_session_type_by_index(
    session_id: String,
    run_id: Option<u64>,
    module_base: String,
    index: u32,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
) -> Result<Option<TypeLayoutData>> {
    let base = super::parse_hex_u64(&module_base, "module base")?;
    let result = super::with_live_query(&session_id, &session_states, &oob_pool, run_id, |oob, pid| {
        oob.get_type_by_index(pid, base, index)
    });
    match super::flatten_oob(result) {
        Ok(layout) => Ok(layout.map(Into::into)),
        Err(e) => Err(Error::InternalCommunication(e)),
    }
}

// -------------------------------------------------------------------------
// Custom types
// -------------------------------------------------------------------------

/// List all user-defined type definitions.
#[tauri::command]
pub fn list_custom_types() -> Result<std::sync::Arc<Vec<CustomTypeDef>>> {
    STORE.load()
}

/// Create or update a user-defined type (upsert by id; assigns an id when empty).
/// Returns the stored definition.
#[tauri::command]
pub fn save_custom_type(def: CustomTypeDef) -> Result<CustomTypeDef> {
    STORE.save(def)
}

/// Delete a user-defined type by id.
#[tauri::command]
pub fn delete_custom_type(id: String) -> Result<()> {
    STORE.delete(&id)
}

#[tauri::command]
pub async fn import_custom_type_header(
    path: String,
    confirmation: Option<String>,
) -> Result<HeaderImportOutcome> {
    super::run_blocking(move || STORE.import(std::path::Path::new(&path), confirmation.as_deref()))
        .await
}

/// Parse a C-like struct/union declaration into a (not-yet-saved) definition.
#[tauri::command]
pub fn parse_custom_type_text(text: String) -> Result<CustomTypeDef> {
    custom_types::parse_c_struct(&text).map_err(Error::InvalidParameter)
}

/// Resolve a user-defined type (by id) into a full `TypeLayoutData`, using the session
/// to size any referenced PDB types. The UI resolves customs through the
/// `get_session_type` name-shadowing path; this id-keyed variant serves the e2e tests
/// (deterministic even when names collide).
#[tauri::command]
pub fn resolve_custom_type(
    session_id: String,
    id: String,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
) -> Result<TypeLayoutData> {
    let customs = STORE.load()?;
    let def = customs
        .iter()
        .find(|t| t.id == id)
        .ok_or_else(|| Error::InvalidParameter(format!("No custom type with id {}", id)))?;
    resolve_custom_def(def, &customs, &session_id, &session_states, &oob_pool, None)
}

// -------------------------------------------------------------------------
// Custom-type resolution helpers
// -------------------------------------------------------------------------

fn resolve_custom_def(
    def: &CustomTypeDef,
    customs: &[CustomTypeDef],
    session_id: &str,
    session_states: &SessionStatesMap,
    oob_pool: &super::OobPool,
    run_id: Option<u64>,
) -> Result<TypeLayoutData> {
    let result = super::with_live_query(session_id, session_states, oob_pool, run_id, |client, pid| {
        Layouts::new(customs, false, &mut |name| {
            let layout = client.get_type(pid, None, name).ok()??;
            let index = layout.index;
            Some(ResolvedNamed {
                type_ref: TypeRefData {
                    name: layout.name,
                    size: layout.size,
                    class: match layout.kind {
                        UdtKind::Enum => TypeClassData::Enum { index },
                        UdtKind::Struct | UdtKind::Class | UdtKind::Union => TypeClassData::Udt { index },
                    },
                },
                module_base: Some(format!("0x{:X}", layout.module_base)),
            })
        })
        .layout(def)
    });
    match result {
        Ok(layout) => layout,
        Err(e) if run_id.is_some() => return Err(e),
        Err(_) => Layouts::new(customs, false, &mut |_| None).layout(def),
    }
    .map_err(Error::InvalidParameter)
}
