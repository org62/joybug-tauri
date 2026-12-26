use crate::activity::ActivityKind;
use crate::error::Result;
use crate::session::memory::{
    process_dereference_batch, process_dereference_request, process_memory_read,
    process_memory_regions_request, process_memory_search, process_memory_write, protect_range,
};
use super::types::{ProtectRange, ProtectResult};
use crate::session::types::{DebugSession, ScanScope};
use crate::session::UICommand;
use crate::state::{SessionStateUI, SessionStatesMap};
use std::sync::{Arc, Mutex};
use tauri::State;
use tracing::info;

#[tauri::command]
pub fn request_memory_read(
    session_id: String,
    address: u64,
    size: usize,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    // Both the paused loop and the OOB fallback run `process_memory_read`, which
    // emits `memory-read-updated`/`-error` on either path.
    let handle = Some(app_handle);
    super::paused_or_oob(
        &session_id, &session_states, &oob_pool,
        UICommand::ReadMemory { address, size },
        |client, pid| process_memory_read(client, &handle, pid, address, size),
    )
}

/// Admit in IPC order, but resolve only after the write (not just the enqueue).
/// The reply is private to this request even when two grids edit the same address.
pub(crate) fn request_memory_write(invoke: tauri::ipc::Invoke) -> bool {
    use tauri::Manager;
    const NAME: &str = "request_memory_write";
    let submit = || -> std::result::Result<_, tauri::ipc::InvokeError> {
        let session_id: String = super::ingress_arg(&invoke, NAME, "sessionId")?;
        let run_id = super::ingress_arg(&invoke, NAME, "runId")?;
        let address = super::ingress_arg(&invoke, NAME, "address")?;
        let data: Vec<u8> = super::ingress_arg(&invoke, NAME, "data")?;
        let app = invoke.message.webview_ref().app_handle();
        let (reply, answer) = tokio::sync::mpsc::channel(1);
        super::paused_or_oob_for_run(
            &session_id, &app.state::<SessionStatesMap>(), &app.state::<super::OobPool>(), run_id,
            UICommand::WriteMemory { address, data: data.clone(), reply: reply.clone() },
            |client, pid| {
                let result = process_memory_write(client, &Some(app.clone()), pid, address, &data);
                let _ = reply.try_send(result);
            },
        )?;
        Ok(answer)
    };
    match submit() {
        Err(err) => invoke.resolver.invoke_error(err),
        Ok(mut answer) => invoke.resolver.respond_async(async move {
            answer.recv().await.unwrap_or_else(|| Err("Write cancelled".into())).map_err(Into::into)
        }),
    }
    true
}

/// Read a small chunk at each address in one call over the pooled live OOB
/// connection (works Paused, Running, and non-invasive Open). Returns bytes
/// per address, None where unreadable. Used by result lists (memory search)
/// for live byte previews, bypassing the event-based single-read path.
#[tauri::command]
pub fn read_memory_batch(
    session_id: String,
    run_id: u64,
    addresses: Vec<String>,
    size: usize,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
) -> Result<Vec<Option<Vec<u8>>>> {
    let size = size.clamp(1, 64);
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    super::with_run_client(&session_arc, &session_id, &oob_pool, run_id, super::OobLane::Live, |client, pid| {
        addresses
            .iter()
            .take(256)
            .map(|s| {
                super::parse_hex_u64(s, "address")
                    .ok()
                    .and_then(|addr| client.read_memory(pid, addr, size).ok())
            })
            .collect()
    })
}

/// Read `size` bytes at a hex `address` over the pooled OOB client, returning the
/// bytes in the command result ("sync") instead of via an event. Unlike
/// `read_memory_batch` (capped at 64 bytes), this supports arbitrary sizes — used
/// to read a whole struct blob for the type overlay. `None` when the read fails
/// (e.g. unmapped page). Registered on the blocking IPC pool: the type overlay
/// calls this per node on a 500ms cadence.
#[tauri::command]
pub fn read_memory_sync(
    session_id: String,
    run_id: Option<u64>,
    address: String,
    size: usize,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
) -> Result<Option<Vec<u8>>> {
    let addr = super::parse_hex_u64(&address, "address")?;
    let size = size.clamp(1, 1024 * 1024);
    super::with_live_query(&session_id, &session_states, &oob_pool, run_id, |client, pid| {
        client.read_memory(pid, addr, size).ok()
    })
}

#[tauri::command]
pub fn request_set_register(
    session_id: String,
    run_id: u64,
    register_name: String,
    value: String,
    session_states: State<'_, SessionStatesMap>,
) -> Result<()> {
    let value = super::parse_hex_u64(&value, "hex value")?;

    super::send_paused_for_run(&session_id, &session_states, Some(run_id), |_| {
        UICommand::SetRegister { register_name: register_name.clone(), value }
    })?;
    info!("Set register request sent for session {}: {} = 0x{:X}", session_id, register_name, value);
    Ok(())
}

/// Change the protection of each range to `protect` (a `PAGE_*` value) over the
/// OOB connection, so it works on a running target where the OS allows it.
/// Every range reports its own outcome: one bad range does not cost the rest of
/// a selection. The caller re-requests the region list afterwards.
#[tauri::command]
pub fn set_memory_protection(
    session_id: String,
    run_id: u64,
    ranges: Vec<ProtectRange>,
    protect: u32,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<Vec<ProtectResult>> {
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    let results = super::with_run_client(&session_arc, &session_id, &oob_pool, run_id, super::OobLane::Live, move |client, pid| {
        ranges
            .into_iter()
            .map(|range| {
                let outcome = super::parse_hex_u64(&range.address, "address")
                    .map_err(|e| e.to_string())
                    .and_then(|address| protect_range(client, pid, address, range.size, protect));
                ProtectResult {
                    address: range.address,
                    size: range.size,
                    old_protect: outcome.as_ref().ok().copied(),
                    error: outcome.err(),
                }
            })
            .collect::<Vec<_>>()
    })?;
    let new_name = joybug_core::formatting::memory::protect_to_str(protect);
    for r in &results {
        let session = Some(session_id.clone());
        match (&r.old_protect, &r.error) {
            (Some(old), _) => crate::ui_logger::log_info(
                &app_handle,
                &format!(
                    "Protection of {} (+0x{:X}) changed: {} -> {}",
                    r.address, r.size, joybug_core::formatting::memory::protect_to_str(*old), new_name
                ),
                session,
            ),
            (None, error) => crate::ui_logger::log_error(
                &app_handle,
                &format!(
                    "Changing protection of {} (+0x{:X}) to {} failed: {}",
                    r.address, r.size, new_name, error.as_deref().unwrap_or("unknown error")
                ),
                session,
            ),
        }
    }
    Ok(results)
}

#[tauri::command]
pub fn request_memory_regions(
    session_id: String,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let handle = Some(app_handle);
    super::paused_or_oob(
        &session_id, &session_states, &oob_pool,
        UICommand::GetMemoryRegions,
        |client, pid| process_memory_regions_request(client, &handle, pid),
    )
}

#[tauri::command]
pub fn request_memory_search(
    session_id: String,
    pattern: Vec<u8>,
    max_results: usize,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session = super::get_session_arc(&session_id, &session_states)?;
    with_scan_client(&session, &session_id, &oob_pool, Some(ActivityKind::MemorySearch), |client, pid, scope| {
        process_memory_search(client, &app_handle, scope, pid, pattern, max_results);
    })
}

#[tauri::command]
pub fn request_dereference(
    session_id: String,
    address: String,
    count: usize,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let address = super::parse_hex_u64(&address, "address")?;
    let handle = Some(app_handle);
    super::paused_or_oob(
        &session_id, &session_states, &oob_pool,
        UICommand::Dereference { address, count },
        |client, pid| process_dereference_request(client, &handle, pid, address, count),
    )
}

#[tauri::command]
pub fn request_dereference_batch(
    session_id: String,
    addresses: Vec<String>,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let parsed: std::result::Result<Vec<u64>, _> = addresses
        .iter()
        .map(|a| super::parse_hex_u64(a, "address"))
        .collect();
    let addresses = parsed?;
    let handle = Some(app_handle);
    super::paused_or_oob(
        &session_id, &session_states, &oob_pool,
        UICommand::DereferenceBatch { addresses: addresses.clone() },
        move |client, pid| process_dereference_batch(client, &handle, pid, &addresses),
    )
}

// --- Memory scan & pointer scan ---
//
// These are stateful, multi-step flows whose server-side scanner state lives on a
// single TCP connection. They always run over the session's dedicated scan-pool
// connection — never the paused loop channel — so the
// whole start→next→get_results flow stays on one connection that survives
// pause↔resume and works identically in non-invasive (Open) sessions. The shared
// `process_*` helpers emit the same events the debug loop would.

use crate::session::memory::{
    process_scan_memory_get_results, process_scan_memory_next, process_scan_memory_reset,
    process_scan_memory_start,
};
use crate::session::pointer_scan::{
    process_pointer_scan_apply_filter, process_pointer_scan_get_results,
    process_pointer_scan_rescan, process_pointer_scan_reset, process_pointer_scan_start,
};
use crate::session::string_scan::{
    process_string_scan_get_results, process_string_scan_reset, process_string_scan_start,
};

/// Stateful scans, their transforms and their ordinary polls share a connection.
/// Only a worker doing substantial work owns a badge, not a request awaiting its turn.
pub(super) fn with_scan_client<R>(
    session: &Arc<Mutex<SessionStateUI>>,
    session_id: &str,
    pool: &super::OobPool,
    kind: Option<ActivityKind>,
    work: impl FnOnce(&mut DebugSession, u32, ScanScope<'_>) -> R,
) -> Result<R> {
    let run = super::guest_ipc::scan_run()?;
    super::with_run_client(session, session_id, pool, run.id(), super::OobLane::Scan, |client, pid| {
        let _activity = kind.map(|kind| run.begin(kind));
        work(client, pid, ScanScope { session_id, run_id: run.id() })
    })
}

/// Scanner thread count from settings; `0` (the default) means "all cores",
/// mapped to `None` for the scanner.
fn scan_thread_count(settings: &crate::settings::SettingsState) -> Option<usize> {
    match settings.lock().map(|s| s.scan_thread_count).unwrap_or(0) {
        0 => None,
        n => Some(n),
    }
}

#[tauri::command]
pub fn request_scan_memory_start(
    session_id: String,
    value_type: String,
    compare_type: String,
    value: Option<String>,
    value2: Option<String>,
    alignment: Option<usize>,
    float_tolerance: Option<f64>,
    writable_only: bool,
    session_states: State<'_, SessionStatesMap>,
    settings: State<'_, crate::settings::SettingsState>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let thread_count = scan_thread_count(&settings);
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    with_scan_client(&session_arc, &session_id, &oob_pool, Some(ActivityKind::ValueScan), |client, pid, scope| {
        process_scan_memory_start(client, &app_handle, scope, pid, &value_type, &compare_type, value, value2, alignment, float_tolerance, writable_only, thread_count);
    })?;
    info!("Scan memory start processed for session {}", session_id);
    Ok(())
}

#[tauri::command]
pub fn request_scan_memory_next(
    session_id: String,
    scan_id: u64,
    value_type: String,
    compare_type: String,
    value: Option<String>,
    value2: Option<String>,
    float_tolerance: Option<f64>,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    with_scan_client(&session_arc, &session_id, &oob_pool, Some(ActivityKind::ValueScan), |client, _pid, scope| {
        process_scan_memory_next(client, &app_handle, scope, scan_id, &value_type, &compare_type, value, value2, float_tolerance);
    })?;
    info!("Scan memory next processed for session {}", session_id);
    Ok(())
}

#[tauri::command]
pub fn request_scan_memory_get_results(
    session_id: String,
    scan_id: u64,
    offset: u64,
    count: u64,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    with_scan_client(&session_arc, &session_id, &oob_pool, None, |client, _pid, scope| {
        process_scan_memory_get_results(client, &app_handle, scope, scan_id, offset, count);
    })?;
    info!("Scan memory get results processed for session {}", session_id);
    Ok(())
}

#[tauri::command]
pub fn request_scan_memory_reset(
    session_id: String,
    scan_id: u64,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    with_scan_client(&session_arc, &session_id, &oob_pool, None, |client, _pid, scope| {
        process_scan_memory_reset(client, &app_handle, scope, scan_id);
    })?;
    info!("Scan memory reset processed for session {}", session_id);
    Ok(())
}

// --- Pointer Scan ---

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn request_pointer_scan_start(
    session_id: String,
    target_address: u64,
    max_offset: u64,
    max_depth: u32,
    max_results: Option<u64>,
    modules: Option<Vec<u64>>,
    writable_only: bool,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    with_scan_client(&session_arc, &session_id, &oob_pool, Some(ActivityKind::PointerScan), |client, pid, scope| {
        process_pointer_scan_start(client, &app_handle, scope, pid, target_address, max_offset, max_depth, max_results, modules, writable_only);
    })?;
    info!("Pointer scan start processed for session {}", session_id);
    Ok(())
}

#[tauri::command]
pub fn request_pointer_scan_get_results(
    session_id: String,
    results_path: String,
    offset: u64,
    count: u64,
    offset_filter: Vec<u64>,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    let kind = (!offset_filter.is_empty()).then_some(ActivityKind::PointerScan);
    with_scan_client(&session_arc, &session_id, &oob_pool, kind, |client, pid, scope| {
        process_pointer_scan_get_results(client, &app_handle, scope, pid, results_path, offset, count, offset_filter);
    })?;
    info!("Pointer scan get results processed for session {}", session_id);
    Ok(())
}

#[tauri::command]
pub fn request_pointer_scan_reset(
    session_id: String,
    results_path: String,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    with_scan_client(&session_arc, &session_id, &oob_pool, None, |client, _pid, scope| {
        process_pointer_scan_reset(client, &app_handle, scope, results_path);
    })?;
    info!("Pointer scan reset processed for session {}", session_id);
    Ok(())
}

#[tauri::command]
pub fn request_pointer_scan_apply_filter(
    session_id: String,
    results_path: String,
    offset_filter: Vec<u64>,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    with_scan_client(&session_arc, &session_id, &oob_pool, Some(ActivityKind::PointerScan), |client, _pid, scope| {
        process_pointer_scan_apply_filter(client, &app_handle, scope, results_path, offset_filter);
    })?;
    info!("Pointer scan apply-filter processed for session {}", session_id);
    Ok(())
}

#[tauri::command]
pub fn request_pointer_scan_rescan(
    session_id: String,
    results_path: String,
    target_address: u64,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    with_scan_client(&session_arc, &session_id, &oob_pool, Some(ActivityKind::PointerScan), |client, pid, scope| {
        process_pointer_scan_rescan(client, &app_handle, scope, pid, results_path, target_address);
    })?;
    info!("Pointer scan rescan processed for session {} (target 0x{:X})", session_id, target_address);
    Ok(())
}

// --- String Scan ---

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn request_string_scan_start(
    session_id: String,
    // `None` span bounds mean "the whole address space" — JS numbers can't
    // carry u64::MAX exactly, so the frontend omits them instead.
    start_address: Option<u64>,
    size: Option<u64>,
    min_length: u32,
    region_filter: String,
    encodings: String,
    contains: String,
    session_states: State<'_, SessionStatesMap>,
    settings: State<'_, crate::settings::SettingsState>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let thread_count = scan_thread_count(&settings);
    let start_address = start_address.unwrap_or(0);
    let size = size.unwrap_or(u64::MAX);
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    with_scan_client(&session_arc, &session_id, &oob_pool, Some(ActivityKind::StringScan), |client, pid, scope| {
        process_string_scan_start(
            client, &app_handle, scope, pid, start_address, size, min_length, thread_count,
            &region_filter, &encodings, contains,
        );
    })?;
    info!("String scan start processed for session {}", session_id);
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn request_string_scan_get_results(
    session_id: String,
    results_path: String,
    offset: u64,
    count: u64,
    filter: String,
    sort_key: String,
    ascending: bool,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    let sort = sort_key.parse().unwrap_or_default();
    let transforms_results = !filter.is_empty() || sort != joybug_core::protocol::StringSortKey::Address;
    with_scan_client(&session_arc, &session_id, &oob_pool, transforms_results.then_some(ActivityKind::StringScan), |client, _pid, scope| {
        process_string_scan_get_results(client, &app_handle, scope, results_path, offset, count, filter, sort, ascending);
    })?;
    info!("String scan get results processed for session {}", session_id);
    Ok(())
}

#[tauri::command]
pub fn request_string_scan_reset(
    session_id: String,
    results_path: String,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    with_scan_client(&session_arc, &session_id, &oob_pool, None, |client, _pid, scope| {
        process_string_scan_reset(client, &app_handle, scope, results_path);
    })?;
    info!("String scan reset processed for session {}", session_id);
    Ok(())
}
