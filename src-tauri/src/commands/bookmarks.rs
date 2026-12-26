use crate::bookmark_store::{self, Exported, Imported, STORE};
use crate::error::{Error, Result};
use crate::session::{bookmarks, UICommand};
use crate::state::{SessionStateUI, SessionStatesMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, State};
use tracing::info;

/// Admission binds a transfer to this session object and target, not to a
/// process: starting or stopping the same target does not invalidate it.
struct Target {
    session: Arc<Mutex<SessionStateUI>>,
    id: String,
    key: String,
}

impl Target {
    fn capture(id: String, app: &AppHandle) -> Result<Self> {
        let session = super::get_session_arc(&id, &app.state::<SessionStatesMap>())?;
        let key = {
            let state = session.lock().unwrap();
            if state.guest_lifecycle.deleted() {
                return Err(Error::SessionNotFound(id));
            }
            if state.linux_guest.is_some() {
                return Err(Error::InvalidSessionState("Bookmarks are unavailable for managed guests".into()));
            }
            state.target_store_key().into_owned()
        };
        Ok(Self { session, id, key })
    }

    fn commit<T>(&self, edit: impl FnOnce(&mut SessionStateUI) -> Result<T>) -> Result<T> {
        let mut state = self.session.lock().unwrap();
        if state.guest_lifecycle.deleted() || state.linux_guest.is_some() || state.target_store_key() != self.key {
            return Err(Error::InvalidSessionState("Bookmark target changed".into()));
        }
        edit(&mut state)
    }

    fn change<T>(&self, app: &AppHandle, edit: impl FnOnce(&mut SessionStateUI) -> Result<T>) -> Result<T> {
        let (outcome, refresh) = self.commit(|s| {
            let outcome = edit(s)?;
            let refresh = (super::target_pid(s).is_ok() && s.bookmarks.iter().any(|b| b.kind != "expression"))
                .then(|| s.activity.id());
            Ok((outcome, refresh))
        })?;
        bookmarks::emit_bookmarks_event_from_state(&self.session, app);
        // A committed definition is independent of target readability. Refresh
        // live values after releasing both locks, never inside the transaction.
        if let Some(run) = refresh {
            let session = self.session.clone();
            let id = self.id.clone();
            let app = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let pool = app.state::<super::OobPool>();
                let _ = super::with_run_client(&session, &id, &pool, run, super::OobLane::Live, |client, pid| {
                    bookmarks::emit_bookmarks_event(client, pid, &Some(app.clone()));
                });
            });
        }
        Ok(outcome)
    }
}

async fn with_target<T: Send + 'static>(
    id: String, app: AppHandle,
    job: impl FnOnce(Target, AppHandle) -> Result<T> + Send + 'static,
) -> std::result::Result<T, String> {
    let target = Target::capture(id, &app).map_err(|e| e.to_string())?;
    super::run_blocking(move || job(target, app)).await.map_err(|e| match e {
        Error::TargetOperation(message) => message,
        _ => e.to_string(),
    })
}

#[tauri::command]
pub async fn save_bookmark_expression(
    session_id: String, id: Option<String>, expression: String, app_handle: AppHandle,
) -> std::result::Result<(), String> {
    with_target(session_id, app_handle, move |target, app| {
        target.change(&app, |s| STORE.save_expression(s, id.as_deref(), &expression))
    }).await
}

#[tauri::command]
pub async fn import_bookmarks(
    session_id: String, path: PathBuf, app_handle: AppHandle,
) -> std::result::Result<Imported, String> {
    with_target(session_id, app_handle, move |target, app| {
        let incoming = bookmark_store::read_transfer(&path)?;
        target.change(&app, |s| STORE.import(s, incoming))
    }).await
}

#[tauri::command]
pub async fn export_bookmarks(
    session_id: String, path: PathBuf, overwrite: Option<bool>, app_handle: AppHandle,
) -> std::result::Result<Exported, String> {
    with_target(session_id, app_handle, move |target, _| {
        let staged = STORE.prepare_export(&target.key, &path)?;
        target.commit(|_| staged.publish(&path, overwrite.unwrap_or(false)))
    }).await
}

fn check_scalar(session: &Mutex<SessionStateUI>, id: &str) -> Result<()> {
    let state = session.lock().unwrap();
    if !matches!(bookmark_store::find(&state.bookmarks, id)?.kind.as_str(), "value" | "pointer") {
        return Err(Error::InvalidParameter("Only value and pointer bookmarks support scalar operations".into()));
    }
    Ok(())
}

fn check_type(value_type: &str) -> Result<()> {
    bookmark_store::value_type_size(value_type)
        .map(|_| ())
        .ok_or_else(|| Error::InvalidParameter(format!("Invalid bookmark value type '{value_type}'")))
}

/// Bookmark commands run inside the paused debug loop when the session is paused.
/// Otherwise (running without a pause, or a non-invasive `Open` session) they run
/// over the session's persistent *live* OOB pool connection, which shares the
/// session state Arc and stays alive for the session's lifetime — so server-side
/// value freezes (registered per-connection) survive, unlike a throwaway client.

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn add_bookmark(
    session_id: String,
    kind: String,
    address: String,
    value_type: Option<String>,
    name: Option<String>,
    comment: Option<String>,
    pointer_offsets: Option<Vec<String>>,
    base_symbol: Option<String>,
    asm_text: Option<String>,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let value_type = match kind.as_str() {
        "value" | "pointer" => {
            let vt = value_type.unwrap_or_else(|| "U32".into());
            check_type(&vt)?;
            Some(vt)
        }
        "code" if value_type.is_none() => None,
        _ => return Err(Error::InvalidParameter("Expected a value, pointer or code bookmark".into())),
    };
    if (kind != "pointer" && (pointer_offsets.is_some() || base_symbol.is_some()))
        || (kind != "code" && asm_text.is_some())
    {
        return Err(Error::InvalidParameter("Fields do not match the bookmark kind".into()));
    }
    let address = super::parse_hex_u64(&address, "address")?;
    let pointer_offsets = match pointer_offsets {
        Some(offs) => Some(
            offs.iter()
                .map(|o| super::parse_hex_u64(o, "offset"))
                .collect::<Result<Vec<_>>>()?,
        ),
        None if kind == "pointer" => Some(Vec::new()),
        None => None,
    };
    let cmd = UICommand::AddBookmark {
        kind: kind.clone(), address, value_type: value_type.clone(), name: name.clone(),
        comment: comment.clone(), pointer_offsets: pointer_offsets.clone(),
        base_symbol: base_symbol.clone(), asm_text: asm_text.clone(),
    };
    let handle = Some(app_handle);
    super::paused_or_oob(&session_id, &session_states, &oob_pool, cmd, |client, pid| {
        bookmarks::process_add_bookmark(client, &handle, pid, kind, address, value_type, name, comment, pointer_offsets, base_symbol, asm_text);
    })?;
    info!("Add bookmark processed for session {} at 0x{:X}", session_id, address);
    Ok(())
}

#[tauri::command]
pub fn remove_bookmark(
    session_id: String,
    id: String,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    remove_bookmarks(session_id, vec![id], session_states, oob_pool, app_handle)
}

#[tauri::command]
pub fn remove_bookmarks(
    session_id: String,
    ids: Vec<String>,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    let offline_handle = app_handle.clone();
    let handle = Some(app_handle);
    super::paused_or_offline_or_oob(
        &session_arc, &session_id, &oob_pool,
        UICommand::RemoveBookmarks { ids: ids.clone() },
        || bookmarks::remove_bookmarks_offline(&session_arc, &offline_handle, &ids),
        |client, pid| bookmarks::process_remove_bookmarks(client, &handle, pid, &ids),
    )?;
    Ok(())
}

#[tauri::command]
pub fn update_bookmark(
    session_id: String,
    id: String,
    name: Option<String>,
    comment: Option<String>,
    group: Option<String>,
    value_type: Option<String>,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    if let Some(vt) = &value_type {
        check_scalar(&session_arc, &id)?;
        check_type(vt)?;
    }
    let cmd = UICommand::UpdateBookmark {
        id: id.clone(), name: name.clone(), comment: comment.clone(),
        group: group.clone(), value_type: value_type.clone(),
    };
    let offline_handle = app_handle.clone();
    let handle = Some(app_handle);
    let (o_name, o_comment, o_group, o_value_type) =
        (name.clone(), comment.clone(), group.clone(), value_type.clone());
    super::paused_or_offline_or_oob(
        &session_arc, &session_id, &oob_pool, cmd,
        || bookmarks::update_bookmark_offline(&session_arc, &offline_handle, &id, o_name, o_comment, o_group, o_value_type),
        |client, pid| bookmarks::process_update_bookmark(client, &handle, pid, &id, name, comment, group, value_type),
    )?;
    Ok(())
}

#[tauri::command]
pub fn set_bookmark_value(
    session_id: String,
    id: String,
    value: String,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    check_scalar(&session_arc, &id)?;
    let cmd = UICommand::SetBookmarkValue { id: id.clone(), value: value.clone() };
    let handle = Some(app_handle);
    super::paused_or_oob(&session_id, &session_states, &oob_pool, cmd, |client, pid| {
        bookmarks::process_set_bookmark_value(client, &handle, pid, &id, &value);
    })
}

#[tauri::command]
pub fn toggle_bookmark_lock(
    session_id: String,
    id: String,
    locked: bool,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    check_scalar(&session_arc, &id)?;
    // Locking needs a live cell to freeze, so it is refused with no process;
    // unlocking is a flag clear the offline path handles.
    if locked && super::is_stopped(&session_arc) {
        return Err(crate::error::Error::InvalidSessionState("Session is stopped".to_string()));
    }
    let offline_handle = app_handle.clone();
    let handle = Some(app_handle);
    super::paused_or_offline_or_oob(
        &session_arc, &session_id, &oob_pool,
        UICommand::ToggleBookmarkLock { id: id.clone(), locked },
        || bookmarks::unlock_bookmark_offline(&session_arc, &offline_handle, &id),
        |client, pid| bookmarks::process_toggle_bookmark_lock(client, &handle, pid, &id, locked),
    )?;
    Ok(())
}

#[tauri::command]
pub fn refresh_bookmarks(
    session_id: String,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session = super::get_session_arc(&session_id, &session_states)?;
    if session.lock().unwrap().bookmarks.iter().all(|b| b.kind == "expression") {
        return Ok(());
    }
    // When paused, route through the session channel (so the freeze stays on the
    // session's own connection). When running, read live values over a reused OOB
    // connection — same pattern as memory reads — so bookmark values keep updating
    // without a pause, and high-frequency polling doesn't churn TCP connections.
    // The OOB client shares the session's state Arc, so it resolves and reads
    // exactly as the in-session path does, then emits bookmarks-updated.
    let handle = Some(app_handle);
    super::paused_or_oob(&session_id, &session_states, &oob_pool, UICommand::RefreshBookmarks, |client, pid| {
        bookmarks::emit_bookmarks_event(client, pid, &handle);
    })
}
