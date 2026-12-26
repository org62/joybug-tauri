use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};
use tracing::{info, warn};

use super::helpers::{module_containing, ModuleNames};
use super::types::DebugSession;
use crate::bookmark_store::{find, value_type_size, STORE};
use crate::error::{Error, Result};
use crate::state::{BookmarkInfo, ResolvedBookmark, SessionStateUI};

// ----- value type helpers (U8..F64, matching the memory scanner) -----

/// Format raw bytes as a display string for the given type (matches the scanner).
fn format_value(vt: &str, bytes: &[u8]) -> String {
    match vt {
        "U8" if !bytes.is_empty() => format!("{} (0x{:02X})", bytes[0], bytes[0]),
        "U16" if bytes.len() >= 2 => {
            let v = u16::from_le_bytes([bytes[0], bytes[1]]);
            format!("{} (0x{:04X})", v, v)
        }
        "U32" if bytes.len() >= 4 => {
            let v = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
            format!("{} (0x{:08X})", v, v)
        }
        "U64" if bytes.len() >= 8 => {
            let v = u64::from_le_bytes(bytes[..8].try_into().unwrap());
            format!("{} (0x{:016X})", v, v)
        }
        "F32" if bytes.len() >= 4 => {
            format!("{}", f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
        }
        "F64" if bytes.len() >= 8 => {
            format!("{}", f64::from_le_bytes(bytes[..8].try_into().unwrap()))
        }
        _ => "?".to_string(),
    }
}

/// Encode a user-entered value string (decimal, 0x hex, or float) to LE bytes.
fn encode_value(vt: &str, s: &str) -> Option<Vec<u8>> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    let is_hex = s.starts_with("0x") || s.starts_with("0X");
    let hex = &s.get(2..).unwrap_or("");
    match vt {
        "U8" => {
            let v: u8 = if is_hex { u8::from_str_radix(hex, 16).ok()? } else { s.parse().ok()? };
            Some(v.to_le_bytes().to_vec())
        }
        "U16" => {
            let v: u16 = if is_hex { u16::from_str_radix(hex, 16).ok()? } else { s.parse().ok()? };
            Some(v.to_le_bytes().to_vec())
        }
        "U32" => {
            let v: u32 = if is_hex { u32::from_str_radix(hex, 16).ok()? } else { s.parse().ok()? };
            Some(v.to_le_bytes().to_vec())
        }
        "U64" => {
            let v: u64 = if is_hex { u64::from_str_radix(hex, 16).ok()? } else { s.parse().ok()? };
            Some(v.to_le_bytes().to_vec())
        }
        "F32" => Some(s.parse::<f32>().ok()?.to_le_bytes().to_vec()),
        "F64" => Some(s.parse::<f64>().ok()?.to_le_bytes().to_vec()),
        _ => None,
    }
}

/// A plain, re-parseable string for raw bytes (used to persist a locked value).
fn value_to_plain(vt: &str, bytes: &[u8]) -> String {
    match vt {
        "U8" if !bytes.is_empty() => bytes[0].to_string(),
        "U16" if bytes.len() >= 2 => u16::from_le_bytes([bytes[0], bytes[1]]).to_string(),
        "U32" if bytes.len() >= 4 => u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]).to_string(),
        "U64" if bytes.len() >= 8 => u64::from_le_bytes(bytes[..8].try_into().unwrap()).to_string(),
        "F32" if bytes.len() >= 4 => f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]).to_string(),
        "F64" if bytes.len() >= 8 => f64::from_le_bytes(bytes[..8].try_into().unwrap()).to_string(),
        _ => String::new(),
    }
}

// ----- address resolution -----

use crate::state::bookmark_static_address as static_base;

/// Resolve the absolute address a bookmark points at, following the pointer chain
/// for "pointer" bookmarks (joybug-core convention:
/// `addr = base; for off in offsets { addr = read_u64(addr) + off }`).
fn resolve_address(
    session: &mut DebugSession,
    pid: u32,
    modules: &[joybug_core::protocol_io::ModuleInfo],
    bm: &BookmarkInfo,
    names: ModuleNames,
) -> Option<u64> {
    let base = static_base(bm, modules, names)?;
    if bm.kind == "pointer" {
        let mut addr = base;
        if let Some(offsets) = &bm.pointer_offsets {
            for off in offsets {
                let buf = session.read_memory(pid, addr, 8).ok()?;
                if buf.len() < 8 {
                    return None;
                }
                let ptr = u64::from_le_bytes(buf[..8].try_into().unwrap());
                addr = ptr.wrapping_add(*off);
            }
        }
        Some(addr)
    } else {
        Some(base)
    }
}

/// The (base, offsets) to register a server-side freeze with. For pointer
/// bookmarks this is the static base + pointer chain, so the freeze re-resolves
/// the (moving) target each tick. For other kinds it's the fixed resolved address
/// with no chain. Falls back to the fixed `addr` if the base can't be resolved.
fn freeze_target(
    modules: &[joybug_core::protocol_io::ModuleInfo],
    bm: &BookmarkInfo,
    addr: u64,
    names: ModuleNames,
) -> (u64, Vec<u64>) {
    if bm.kind == "pointer" {
        if let Some(base) = static_base(bm, modules, names) {
            return (base, bm.pointer_offsets.clone().unwrap_or_default());
        }
    }
    (addr, Vec::new())
}

// ----- publication -----

#[derive(serde::Serialize)]
struct BookmarksUpdatedEvent {
    session_id: String,
    run_id: u64,
    bookmark_revision: u64,
    bookmarks: Vec<ResolvedBookmark>,
}

impl BookmarksUpdatedEvent {
    /// Order publications by when the definitions were captured, not when a
    /// possibly slow chain walk or memory read finished.
    fn capture(state: &mut SessionStateUI) -> Self {
        state.bookmark_revision += 1;
        Self {
            session_id: state.id.clone(),
            run_id: state.activity.id(),
            bookmark_revision: state.bookmark_revision,
            bookmarks: Vec::with_capacity(state.bookmarks.len()),
        }
    }

    fn current(&self, state: &SessionStateUI) -> bool {
        self.run_id == state.activity.id() && self.bookmark_revision == state.bookmark_revision
    }

    fn emit(&self, handle: &AppHandle) {
        if let Err(e) = handle.emit("bookmarks-updated", self) {
            warn!("Failed to emit bookmarks-updated event: {e}");
        }
    }
}

/// Resolve + read legacy bookmarks. Expression definitions never trigger a
/// memory read here: their typed projection belongs to the mounted inspector.
pub(crate) fn emit_bookmarks_event(
    session: &mut DebugSession,
    pid: u32,
    app_handle_clone: &Option<AppHandle>,
) {
    let Some(handle) = app_handle_clone.as_ref() else { return };
    let (mut payload, bookmarks, modules, names) = {
        let mut s = session.state.lock().unwrap();
        if s.current_event.as_ref().map(|event| event.pid()).or(s.open_pid) != Some(pid) {
            return;
        }
        let mut payload = BookmarksUpdatedEvent::capture(&mut s);
        if s.bookmarks.iter().all(|b| b.kind == "expression") {
            payload.bookmarks.extend(s.bookmarks.iter().map(|b| b.to_resolved_static(&s)));
            drop(s);
            payload.emit(handle);
            return;
        }
        (payload, s.bookmarks.clone(), s.modules.clone(), s.module_names())
    };
    for bm in &bookmarks {
        let addr = resolve_address(session, pid, &modules, bm, names);
        let current_value = match (addr, &bm.value_type) {
            (Some(a), Some(vt)) if bm.kind != "code" => value_type_size(vt)
                .and_then(|size| session.read_memory(pid, a, size).ok())
                .map(|b| format_value(vt, &b)),
            _ => None,
        };
        payload.bookmarks.push(ResolvedBookmark::build(bm, addr, current_value));
    }
    if payload.current(&session.state.lock().unwrap()) {
        payload.emit(handle);
    }
}

/// Also used immediately after a definition-only commit, before refreshing
/// legacy values. No process or server connection is needed.
pub(crate) fn emit_bookmarks_event_from_state(
    session_state: &Arc<Mutex<SessionStateUI>>,
    handle: &AppHandle,
) {
    let payload = {
        let mut s = session_state.lock().unwrap();
        let mut payload = BookmarksUpdatedEvent::capture(&mut s);
        payload.bookmarks.extend(s.bookmarks.iter().map(|b| b.to_resolved_static(&s)));
        payload
    };
    payload.emit(handle);
}

// ----- definition mutations shared by paused, running and stopped sessions -----

/// Queued commands have no reply channel; surface persistence failures rather
/// than reporting a change to the UI that will disappear on reload.
fn committed<T>(result: Result<T>, handle: Option<&AppHandle>) -> Option<T> {
    match result {
        Ok(value) => Some(value),
        Err(error) => {
            warn!("Bookmark edit failed: {error}");
            if let Some(handle) = handle {
                crate::ui_logger::toast_error(handle, &error.to_string());
            }
            None
        }
    }
}

fn edit_and_publish<T>(
    state: &Arc<Mutex<SessionStateUI>>,
    handle: &AppHandle,
    edit: impl FnOnce(&mut SessionStateUI) -> Result<T>,
) {
    let result = edit(&mut state.lock().unwrap());
    if committed(result, Some(handle)).is_some() {
        emit_bookmarks_event_from_state(state, handle);
    }
}

fn update_metadata(
    state: &mut SessionStateUI,
    id: &str,
    name: Option<String>,
    comment: Option<String>,
    group: Option<String>,
    value_type: Option<String>,
) -> Result<()> {
    if value_type.is_some() && find(&state.bookmarks, id)?.kind == "expression" {
        return Err(Error::InvalidParameter("Expression bookmarks have no scalar override".into()));
    }
    STORE.edit(state, id, |b| {
        b.name.clone_from(&name);
        b.comment.clone_from(&comment);
        b.group.clone_from(&group);
        if value_type.is_some() {
            b.value_type.clone_from(&value_type);
        }
    })
}

pub(crate) fn remove_bookmarks_offline(
    session_state: &Arc<Mutex<SessionStateUI>>,
    handle: &AppHandle,
    ids: &[String],
) {
    edit_and_publish(session_state, handle, |s| STORE.remove(s, ids));
}

pub(crate) fn update_bookmark_offline(
    session_state: &Arc<Mutex<SessionStateUI>>,
    handle: &AppHandle,
    id: &str,
    name: Option<String>,
    comment: Option<String>,
    group: Option<String>,
    value_type: Option<String>,
) {
    edit_and_publish(session_state, handle, |s| update_metadata(s, id, name, comment, group, value_type));
}

pub(crate) fn unlock_bookmark_offline(
    session_state: &Arc<Mutex<SessionStateUI>>,
    handle: &AppHandle,
    id: &str,
) {
    edit_and_publish(session_state, handle, |s| STORE.unlock(s, id));
}

// ----- command processing -----

#[allow(clippy::too_many_arguments)]
pub(crate) fn process_add_bookmark(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    kind: String,
    address: u64,
    value_type: Option<String>,
    name: Option<String>,
    comment: Option<String>,
    pointer_offsets: Option<Vec<u64>>,
    base_symbol: Option<String>,
    asm_text: Option<String>,
) {
    let (module_name, module_offset, raw_address) = {
        let state = session.state.lock().unwrap();
        let names = state.module_names();
        match module_containing(&state.modules, address) {
            Some(m) => (Some(names.key(names.stem(&m.name))), Some(address - m.base), None),
            None => (None, None, Some(format!("0x{:X}", address))),
        }
    };

    let bookmark = BookmarkInfo {
        id: uuid::Uuid::new_v4().to_string(),
        kind,
        module_name,
        module_offset,
        raw_address,
        name,
        comment,
        group: None,
        value_type,
        pointer_offsets,
        base_symbol,
        asm_text,
        ..Default::default()
    };

    let result = STORE.add(&mut session.state.lock().unwrap(), bookmark);
    if committed(result, app_handle_clone.as_ref()).is_some() {
        info!("Added bookmark at 0x{:X}", address);
        emit_bookmarks_event(session, pid, app_handle_clone);
    }
}

pub(crate) fn process_remove_bookmarks(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    ids: &[String],
) {
    let result = STORE.remove(&mut session.state.lock().unwrap(), ids);
    let Some(freezes) = committed(result, app_handle_clone.as_ref()) else { return };
    for fid in freezes {
        let _ = session.unfreeze_value(fid);
    }
    emit_bookmarks_event(session, pid, app_handle_clone);
}

pub(crate) fn process_update_bookmark(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    id: &str,
    name: Option<String>,
    comment: Option<String>,
    group: Option<String>,
    value_type: Option<String>,
) {
    let result = update_metadata(&mut session.state.lock().unwrap(), id, name, comment, group, value_type);
    if committed(result, app_handle_clone.as_ref()).is_some() {
        emit_bookmarks_event(session, pid, app_handle_clone);
    }
}

/// Write a new value to the bookmark's cell once (and update the freeze if locked).
pub(crate) fn process_set_bookmark_value(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    id: &str,
    value: &str,
) {
    let (bm, modules, names) = {
        let s = session.state.lock().unwrap();
        (s.bookmarks.iter().find(|b| b.id == id).cloned(), s.modules.clone(), s.module_names())
    };
    let Some(bm) = bm else { return };
    if bm.kind == "expression" { return; }
    let Some(vt) = bm.value_type.clone() else { return };
    let Some(bytes) = encode_value(&vt, value) else {
        warn!("Could not parse bookmark value '{}' as {}", value, vt);
        return;
    };
    if let Some(addr) = resolve_address(session, pid, &modules, &bm, names) {
        if let Err(e) = session.write_memory(pid, addr, bytes.clone()) {
            warn!("Failed to write bookmark value at 0x{:X}: {}", addr, e);
        }
        // If locked, keep the frozen value in sync.
        let freeze_id = session.state.lock().unwrap().bookmarks.iter().find(|b| b.id == id).and_then(|b| b.freeze_id);
        if let Some(fid) = freeze_id {
            let result = STORE.edit(&mut session.state.lock().unwrap(), id, |b| b.locked_value = Some(value.into()));
            if committed(result, app_handle_clone.as_ref()).is_some() {
                let _ = session.update_freeze_value(fid, bytes);
            }
        }
    }
    emit_bookmarks_event(session, pid, app_handle_clone);
}

/// Lock (server-side freeze) or unlock a bookmark's value.
pub(crate) fn process_toggle_bookmark_lock(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    id: &str,
    locked: bool,
) {
    let (bm, modules, names) = {
        let s = session.state.lock().unwrap();
        (s.bookmarks.iter().find(|b| b.id == id).cloned(), s.modules.clone(), s.module_names())
    };
    let Some(bm) = bm else { return };

    if bm.kind == "expression" { return; }
    if locked {
        if bm.freeze_id.is_some() { return; }
        let Some(vt) = bm.value_type.clone() else { return };
        let Some(size) = value_type_size(&vt) else { return };
        if let Some(addr) = resolve_address(session, pid, &modules, &bm, names) {
            // Freeze the value currently at the cell.
            if let Ok(bytes) = session.read_memory(pid, addr, size) {
                if bytes.len() != size { return; }
                // For pointer bookmarks, freeze the chain (static base + offsets) so
                // the server re-resolves the target each tick and the lock keeps
                // following the value when the chain repoints (e.g. a level reload).
                // Other kinds freeze the fixed resolved address.
                let (freeze_base, freeze_offsets) = freeze_target(&modules, &bm, addr, names);
                match session.freeze_value(pid, freeze_base, bytes.clone(), None, freeze_offsets) {
                    Ok(fid) => {
                        let plain = value_to_plain(&vt, &bytes);
                        let result = STORE.attach_freeze(&mut session.state.lock().unwrap(), &bm, fid, Some(plain));
                        if committed(result, app_handle_clone.as_ref()).is_none() {
                            let _ = session.unfreeze_value(fid);
                            return;
                        }
                        info!("Locked bookmark {} (freeze id {}) at 0x{:X}", id, fid, addr);
                    }
                    Err(e) => warn!("Failed to freeze bookmark {}: {}", id, e),
                }
            }
        }
    } else {
        let result = STORE.unlock(&mut session.state.lock().unwrap(), id);
        if let Some(Some(fid)) = committed(result, app_handle_clone.as_ref()) {
            let _ = session.unfreeze_value(fid);
        }
    }

    emit_bookmarks_event(session, pid, app_handle_clone);
}

/// Re-read live values and emit (called on each pause/step from the frontend).
pub(crate) fn process_refresh_bookmarks(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
) {
    emit_bookmarks_event(session, pid, app_handle_clone);
}

/// On module load, re-establish server-side freezes for locked bookmarks rooted in
/// that module (addresses change with ASLR across runs). The display refreshes on
/// the next pause via `emit_bookmarks_event`.
pub(crate) fn reapply_bookmarks_for_module(
    session: &mut DebugSession,
    pid: u32,
    module_name: &str,
) {
    let names = session.state.lock().unwrap().module_names();
    let want = names.stem(module_name);
    let to_refreeze: Vec<BookmarkInfo> = {
        let s = session.state.lock().unwrap();
        s.bookmarks
            .iter()
            .filter(|b| {
                b.kind != "expression"
                    && b.locked
                    && b.freeze_id.is_none()
                    && b.module_name.as_deref().is_some_and(|name| names.equal(name, want))
            })
            .cloned()
            .collect()
    };

    if to_refreeze.is_empty() {
        return;
    }

    let modules = session.state.lock().unwrap().modules.clone();
    for bm in to_refreeze {
        let (Some(vt), Some(plain)) = (&bm.value_type, &bm.locked_value) else { continue };
        let Some(bytes) = encode_value(vt, plain) else { continue };
        // Re-establish the freeze as soon as the static base is known (the module
        // just loaded). For pointer bookmarks the server follows the chain each
        // tick and tolerates it being temporarily unresolvable — which it almost
        // always is this early after a restart, before the target object exists.
        // So gate on the static base resolving, NOT on the full chain: otherwise
        // the freeze is never registered and the bookmark shows locked but isn't.
        let Some(base) = static_base(&bm, &modules, names) else { continue };
        let (freeze_base, freeze_offsets) = freeze_target(&modules, &bm, base, names);
        if let Ok(fid) = session.freeze_value(pid, freeze_base, bytes, None, freeze_offsets) {
            let result = STORE.attach_freeze(&mut session.state.lock().unwrap(), &bm, fid, None);
            if result.is_ok() {
                info!("Re-froze locked bookmark {} (freeze id {}) at base 0x{:X}", bm.id, fid, freeze_base);
            } else {
                let _ = session.unfreeze_value(fid);
            }
        }
    }
}
