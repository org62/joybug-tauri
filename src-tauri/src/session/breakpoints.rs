use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager};
use tracing::{error, info, warn};

use super::helpers::{format_symbol, is_system_module_path, module_containing};
use super::module_breakpoints;
use super::source::FileLine;
use super::types::DebugSession;
use crate::state::{BreakpointInfo, SessionStateUI, SessionStatusUI};

/// Convert hw_type string to joybug-core HardwareBreakpointType
fn parse_hw_type(hw_type: &str) -> Option<joybug_core::protocol::HardwareBreakpointType> {
    match hw_type {
        "Execute" => Some(joybug_core::protocol::HardwareBreakpointType::Execute),
        "Write" => Some(joybug_core::protocol::HardwareBreakpointType::Write),
        "ReadWrite" => Some(joybug_core::protocol::HardwareBreakpointType::ReadWrite),
        _ => None,
    }
}

/// The source file/line shown on a breakpoint row (display only).
///
/// Never waits for the module's line table: this runs on the session thread,
/// at module load and whenever a breakpoint is set. When the table is still
/// being parsed the row goes without for now and a background refresh fills
/// it in — for every breakpoint of that module at once — when the table lands.
fn resolve_source_line(
    session: &mut DebugSession,
    app_handle: &Option<AppHandle>,
    pid: u32,
    address: u64,
) -> (Option<String>, Option<u32>) {
    match super::source::lookup_file_line(session, pid, address) {
        FileLine::Found(path, line) => (Some(path), Some(line)),
        FileLine::None => (None, None),
        FileLine::Pending => {
            schedule_source_line_refresh(session, app_handle, pid, address);
            (None, None)
        }
    }
}

/// Fill in the source lines of the breakpoints in the module containing
/// `address` once its line table is parsed. A background job per module, on
/// its own connection, off the session thread: at most one runs and one waits
/// (`CoalescedJobs`), and modules do not wait for each other.
fn schedule_source_line_refresh(session: &DebugSession, app_handle: &Option<AppHandle>, pid: u32, address: u64) {
    let Some(handle) = app_handle.clone() else { return };
    let (session_id, module_name) = {
        let state = session.state.lock().unwrap();
        let Some(module) = module_containing(&state.modules, address) else { return };
        (state.id.clone(), state.module_names().key(&module.name))
    };

    let key = format!("source-lines:{session_id}:{module_name}");
    let state_arc = session.state.clone();
    handle.clone().state::<crate::commands::CoalescedJobs>().request(&key, move |_| {
        match crate::commands::create_oob_client(&state_arc) {
            Ok((mut client, _)) => {
                // A request with nothing to do with a breakpoint row must not
                // time out a parse that takes longer than the OOB default.
                let _ = client.set_read_timeout(None);
                refresh_breakpoint_source_lines_for_module(&mut client, &Some(handle), pid, &module_name);
            }
            Err(e) => warn!("Source-line refresh for {}: no OOB client: {}", module_name, e),
        }
    });
}

/// Convert hw_size u8 to joybug-core HardwareBreakpointSize
fn parse_hw_size(hw_size: u8) -> Option<joybug_core::protocol::HardwareBreakpointSize> {
    match hw_size {
        1 => Some(joybug_core::protocol::HardwareBreakpointSize::Byte1),
        2 => Some(joybug_core::protocol::HardwareBreakpointSize::Byte2),
        4 => Some(joybug_core::protocol::HardwareBreakpointSize::Byte4),
        8 => Some(joybug_core::protocol::HardwareBreakpointSize::Byte8),
        _ => None,
    }
}

/// Remove a breakpoint of any kind at `address` from the debuggee. Watchpoints are
/// torn down via `stop_watchpoint_trace`; hardware breakpoints via
/// `remove_hardware_breakpoint`; software via `remove_breakpoint`.
fn remove_bp_of_kind(session: &mut DebugSession, pid: u32, address: u64, bp_kind: &str) -> Result<(), String> {
    match bp_kind {
        "hardware" => session.remove_hardware_breakpoint(pid, address),
        "watchpoint" => session.stop_watchpoint_trace(pid, address),
        _ => session.remove_breakpoint(pid, address),
    }
    .map_err(|e| e.to_string())
}

/// Arm a software breakpoint at `address`, single-shot (auto-removed by the server on
/// first hit) or persistent (Keep handler) depending on `single_shot`.
fn arm_software_breakpoint(session: &mut DebugSession, pid: u32, address: u64, single_shot: bool) -> Result<(), String> {
    if single_shot {
        session.set_single_shot_breakpoint_at(pid, address, |_s, _p, _t, _a| Ok(()))
    } else {
        session.set_breakpoint_at(pid, address, None, |_s, _p, _t, _a| {
            Ok(joybug_core::protocol_io::BreakpointDecision::Keep)
        })
    }
    .map_err(|e| e.to_string())
}

/// Arm a breakpoint of any kind at `address` in the debuggee: a fresh silent access
/// trace for watchpoints, a Keep-handler hardware breakpoint for `"hardware"`, and a
/// software breakpoint (single-shot or persistent) otherwise.
pub(super) fn arm_bp_of_kind(
    session: &mut DebugSession, pid: u32, address: u64, bp_kind: &str, hw_type: Option<&str>,
    hw_size: Option<u8>, single_shot: bool, mapping: Option<(u64, u64)>,
) -> Result<(), String> {
    match bp_kind {
        "hardware" | "watchpoint" => {
            let t = hw_type.and_then(parse_hw_type)
                .unwrap_or(joybug_core::protocol::HardwareBreakpointType::Execute);
            let s = hw_size.and_then(parse_hw_size)
                .unwrap_or(joybug_core::protocol::HardwareBreakpointSize::Byte1);
            if bp_kind == "watchpoint" {
                session.start_watchpoint_trace(pid, address, t, s)
                    .map_err(|e| e.to_string())
            } else {
                session.set_hardware_breakpoint_at(pid, address, t, s, |_s, _p, _t, _a| {
                    Ok(joybug_core::protocol_io::BreakpointDecision::Keep)
                })
                .map_err(|e| e.to_string())
            }
        }
        _ => match mapping {
            Some((base, token)) => match session.arm_module_breakpoint(pid, base, token, address) {
                Ok(true) => Ok(()),
                Ok(false) => Err("Module mapping no longer exists".into()),
                Err(error) => Err(format!("Could not arm breakpoint: {error}")),
            },
            None => arm_software_breakpoint(session, pid, address, single_shot),
        },
    }
}

/// Identity of a module's on-disk file ("size:mtime_ns"), recorded per
/// breakpoint so a rebuilt binary can be detected before persisted RVAs are
/// re-armed at (now wrong) instructions. None when the file can't be inspected
/// (remote target, device path) — the check is then skipped, not failed.
pub(crate) fn module_file_fingerprint(path: &str) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime = meta.modified().ok()?;
    let ns = mtime.duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos();
    Some(format!("{}:{}", meta.len(), ns))
}

pub(crate) fn target_fingerprint(session: &DebugSession, base: u64, path: &str) -> Option<String> {
    let mapping = crate::guest_files::Mapping::for_base(&session.state.lock().unwrap(), base).ok()?;
    match mapping {
        Some(mapping) => mapping.cached_fingerprint(),
        None => module_file_fingerprint(path),
    }
}

/// Fingerprint of the on-disk file of the module containing `address`, if any.
fn module_fingerprint_at(session: &DebugSession, address: u64) -> Option<String> {
    let path = {
        let state = session.state.lock().unwrap();
        state.modules.iter()
            .find(|m| {
                let size = m.size.unwrap_or(0);
                address >= m.base && (size == 0 || address < m.base + size)
            })
            .map(|m| (m.base, m.name.clone()))
    };
    path.and_then(|(base, name)| target_fingerprint(session, base, &name))
}

/// Persist breakpoints to disk for the current session's launch command
pub(crate) fn persist_breakpoints(session_state: &Arc<Mutex<SessionStateUI>>) {
    let state = session_state.lock().unwrap();
    crate::breakpoint_store::save_breakpoints(&state.target_store_key(), &state.breakpoints);
}

/// Emit a breakpoints-updated event to the frontend
pub(crate) fn emit_breakpoints_event(
    session: &DebugSession,
    app_handle_clone: &Option<AppHandle>,
) {
    if let Some(ref handle) = app_handle_clone {
        emit_breakpoints_event_from_state(&session.state, handle);
    }
}

/// Emit `breakpoints-updated` straight from session state — no client needed.
/// Used on process exit and for state-only edits while the session is Stopped.
pub(crate) fn emit_breakpoints_event_from_state(
    session_state: &Arc<Mutex<SessionStateUI>>,
    handle: &AppHandle,
) {
    let (session_id, breakpoints) = {
        let state = session_state.lock().unwrap();
        (state.id.clone(), state.breakpoints.clone())
    };

    #[derive(serde::Serialize)]
    struct BreakpointsUpdatedEvent {
        session_id: String,
        breakpoints: Vec<crate::state::BreakpointInfo>,
    }

    let payload = BreakpointsUpdatedEvent { session_id, breakpoints };
    if let Err(e) = handle.emit("breakpoints-updated", &payload) {
        error!("Failed to emit breakpoints-updated event: {}", e);
    }
}

// ----- state-only edits (session Stopped: no process, every row is inactive) -----

/// The shared tail of every state-only edit: mutate under the lock, then emit
/// and persist -- in that order, once, so the offline paths can't drift apart.
fn edit_and_publish(
    session_state: &Arc<Mutex<SessionStateUI>>,
    handle: &AppHandle,
    edit: impl FnOnce(&mut SessionStateUI),
) {
    let gate = module_breakpoints::gate(session_state);
    let _guard = gate.lock().unwrap();
    edit(&mut session_state.lock().unwrap());
    emit_breakpoints_event_from_state(session_state, handle);
    persist_breakpoints(session_state);
}

/// Drop breakpoint rows by id without touching a debuggee. Only valid while the
/// session is Stopped (every row is already `is_active == false`). Emits + persists.
pub(crate) fn remove_breakpoint_rows_offline(
    session_state: &Arc<Mutex<SessionStateUI>>,
    handle: &AppHandle,
    ids: &[String],
) {
    edit_and_publish(session_state, handle, |state| {
        state.breakpoints.retain(|b| b.is_active || !ids.contains(&b.id));
    });
    info!("Removed {} breakpoint row(s) offline", ids.len());
}

/// Flip the `enabled` flag of every row matching `pred` without arming anything;
/// rows are (re)armed on the next module load via `reapply_breakpoints_for_module`.
/// Only valid while the session is Stopped. Emits + persists.
pub(crate) fn set_breakpoint_enabled_offline(
    session_state: &Arc<Mutex<SessionStateUI>>,
    handle: &AppHandle,
    pred: impl Fn(&crate::state::BreakpointInfo) -> bool,
    enabled: bool,
) {
    edit_and_publish(session_state, handle, |state| {
        for bp in state.breakpoints.iter_mut().filter(|b| !b.is_active && pred(b)) {
            bp.enabled = enabled;
            bp.binding_error = None;
        }
    });
}

/// Rename / regroup a row. Only valid while the session is Stopped. Emits + persists.
pub(crate) fn update_breakpoint_offline(
    session_state: &Arc<Mutex<SessionStateUI>>,
    handle: &AppHandle,
    breakpoint_id: &str,
    name: Option<String>,
    group: Option<String>,
) {
    edit_and_publish(session_state, handle, |state| {
        if let Some(bp) = state.breakpoints.iter_mut().find(|b| b.id == breakpoint_id) {
            bp.name = name;
            bp.group = group;
        }
    });
}

/// Build a friendly hit message for a breakpoint-type debug event by looking up the
/// matching row at `address`: names the group + module/label (e.g. entry/TLS), or the
/// user's breakpoint name. Returns None when no row matches (the caller falls back to
/// the raw event `Display` string).
pub(crate) fn breakpoint_hit_message(session: &DebugSession, address: u64) -> Option<String> {
    let state = session.state.lock().unwrap();
    let bp = state.breakpoints.iter().find(|b| b.address == address)?;
    let label = bp.name.clone()
        .unwrap_or_else(|| format!("{}+0x{:X}", bp.module_name, bp.module_offset));
    let msg = match bp.group.as_deref() {
        Some(group) => format!("{} hit: {} @ 0x{:X}", group, label, address),
        None => format!("Breakpoint hit: {} @ 0x{:X}", label, address),
    };
    Some(msg)
}

/// Drop the (already server-removed) single-shot breakpoint row at `address` after its
/// one hit. Returns true if a row was removed (the caller emits `breakpoints-updated`).
pub(crate) fn remove_single_shot_row_on_hit(session: &mut DebugSession, address: u64) -> bool {
    let mut state = session.state.lock().unwrap();
    let before = state.breakpoints.len();
    state.breakpoints.retain(|b| !(b.address == address && b.single_shot));
    state.breakpoints.len() != before
}

/// Snapshot the addresses that currently have a breakpoint row. Callers doing batch
/// inserts add each newly armed address to the returned set as they go, so the loop
/// stays O(N) without re-scanning (and re-locking) the growing list per address.
fn existing_breakpoint_addresses(session: &DebugSession) -> std::collections::HashSet<u64> {
    let state = session.state.lock().unwrap();
    state.breakpoints.iter().filter_map(|bp| (bp.address != 0).then_some(bp.address)).collect()
}

fn display_symbols(session: &mut DebugSession, pid: u32, addresses: Vec<u64>) -> impl Iterator<Item = Option<String>> + use<> {
    session.try_resolve_addresses_to_symbols(pid, addresses).unwrap_or_default().into_iter()
        .map(|result| result.map(|(module, symbol, offset)| format_symbol(&module, &symbol.name, offset)))
        .chain(std::iter::repeat(None))
}

/// Arm a software breakpoint at `address` and push a new `BreakpointInfo` row (tagged
/// with `group` / `name`) into session state. `single_shot` arms a one-shot breakpoint
/// (auto-removed by the server on first hit). Does NOT emit or persist — callers batch
/// that. The caller must ensure no breakpoint already exists at `address`.
fn add_software_breakpoint(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    address: u64,
    group: Option<String>,
    name: Option<String>,
    auto: bool,
    single_shot: bool,
    symbol: Option<String>,
) {
    let (module_name, module_offset, module_path) = {
        let state = session.state.lock().unwrap();
        let mut found = None;
        for m in &state.modules {
            let module_size = m.size.unwrap_or(0);
            if address >= m.base && (module_size == 0 || address < m.base + module_size) {
                let name = state.module_names().key(&m.name);
                found = Some((name, address - m.base, Some(m.name.clone())));
                break;
            }
        }
        found.unwrap_or_else(|| ("unknown".to_string(), address, None))
    };

    let bp_id = uuid::Uuid::new_v4().to_string();
    let mut is_active = false;

    match arm_software_breakpoint(session, pid, address, single_shot) {
        Ok(()) => {
            is_active = true;
            info!("Set {}breakpoint at 0x{:X} ({}+0x{:X})", if single_shot { "single-shot " } else { "" }, address, module_name, module_offset);
        }
        Err(e) => {
            let msg = format!("Failed to set breakpoint at 0x{:X}: {}", address, e);
            error!("{}", msg);
            if let Some(ref handle) = app_handle_clone {
                crate::ui_logger::log_error(handle, &msg, None);
                crate::ui_logger::toast_error(handle, &msg);
            }
        }
    }

    let (source_file, source_line) = if auto {
        (None, None)
    } else {
        resolve_source_line(session, app_handle_clone, pid, address)
    };

    let module_fingerprint = module_path.as_deref().and_then(|path| target_fingerprint(session, address - module_offset, path));

    let mut state = session.state.lock().unwrap();
    state.breakpoints.push(crate::state::BreakpointInfo {
        id: bp_id,
        address,
        module_name,
        module_offset,
        name,
        group,
        symbol,
        enabled: true,
        is_active,
        bp_kind: "software".to_string(),
        hw_type: None,
        hw_size: None,
        source_file,
        source_line,
        auto,
        single_shot,
        module_fingerprint,
        module_target: None,
        binding_error: None,
        trap_mapping: None,
    });
}

/// Group names for the settings-driven auto breakpoints (module entry / TLS callbacks).
const GROUP_MODULE_ENTRY: &str = "Module Entry";
const GROUP_TLS_CALLBACKS: &str = "TLS Callbacks";

/// The four settings-driven auto-breakpoint toggles, split by user/system module
/// scope for each of entry point / TLS callbacks.
#[derive(Clone, Copy, Default)]
struct AutoBpToggles {
    user_entry: bool,
    system_entry: bool,
    user_tls: bool,
    system_tls: bool,
}

impl AutoBpToggles {
    fn any(self) -> bool {
        self.user_entry || self.system_entry || self.user_tls || self.system_tls
    }
}

/// Read the settings-driven auto-breakpoint toggles. Absent app handle → all off.
fn read_auto_settings(session: &DebugSession, app_handle_clone: &Option<AppHandle>) -> AutoBpToggles {
    // Managed runs can arm named symbols only, never entry-point/TLS offsets.
    if session.state.lock().unwrap().linux_guest.is_some() { return AutoBpToggles::default(); }
    match app_handle_clone {
        Some(handle) => {
            let s = handle.state::<crate::settings::SettingsState>();
            let s = s.lock().unwrap();
            AutoBpToggles {
                user_entry: s.break_on_user_module_entry,
                system_entry: s.break_on_system_module_entry,
                user_tls: s.break_on_user_tls_callbacks,
                system_tls: s.break_on_system_tls_callbacks,
            }
        }
        None => AutoBpToggles::default(),
    }
}

/// Compute the auto-breakpoint targets `(address, group, row-name)` for one loaded
/// module, given the settings toggles. The module's full `path` selects the
/// user vs system (System32/SysWOW64) scope for each of entry / TLS.
fn module_auto_targets(
    session: &mut DebugSession,
    pid: u32,
    base: u64,
    path: &str,
    toggles: AutoBpToggles,
) -> Vec<(u64, &'static str, String)> {
    let names = session.state.lock().unwrap().module_names();
    let is_system = is_system_module_path(path, names.windows());
    let break_entry = if is_system { toggles.system_entry } else { toggles.user_entry };
    let break_tls = if is_system { toggles.system_tls } else { toggles.user_tls };

    let mut targets: Vec<(u64, &'static str, String)> = Vec::new();
    if !break_entry && !break_tls {
        return targets;
    }

    let info = match session.get_module_extra_info(pid, base) {
        Ok(info) => info,
        Err(e) => {
            warn!("Auto breakpoints: failed to read PE info for module @ 0x{:X}: {}", base, e);
            return targets;
        }
    };

    let short = names.basename(path).to_owned();
    if break_entry {
        let entry_rva = info.nt_headers.OptionalHeader.AddressOfEntryPoint;
        // RVA 0 means no entry point (e.g. resource-only DLLs) — skip.
        if entry_rva != 0 {
            targets.push((base + entry_rva as u64, GROUP_MODULE_ENTRY, short.clone()));
        }
    }
    if break_tls {
        for (i, &rva) in info.tls_callbacks.iter().enumerate() {
            targets.push((base + rva as u64, GROUP_TLS_CALLBACKS, format!("{} TLS[{}]", short, i)));
        }
    }
    targets
}

/// Plant settings-driven single-shot software breakpoints for a freshly loaded module:
/// at its entry point and/or each TLS callback, gated by the user/system entry/TLS
/// toggles read from `SettingsState`. The resulting rows are tagged `auto` + `single_shot`
/// (grouped, visible, individually removable, auto-removed on first hit, never persisted).
/// Addresses already covered by an existing breakpoint are skipped, so this composes with
/// `reapply_breakpoints_for_module` (which runs first).
///
/// Call AFTER `reapply_breakpoints_for_module` so user breakpoints win the address.
pub(crate) fn apply_auto_module_breakpoints(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    module_base: u64,
) -> bool {
    let toggles = read_auto_settings(session, app_handle_clone);
    if !toggles.any() {
        return false;
    }

    let (path, run) = {
        let state = session.state.lock().unwrap();
        (state.modules.iter().find(|m| m.base == module_base).map(|m| m.name.clone()), state.activity.clone())
    };
    let path = match path {
        Some(p) => p,
        None => return false,
    };
    let _activity = run.begin(crate::activity::ActivityKind::ModuleBreakpoints);

    let targets = module_auto_targets(session, pid, module_base, &path, toggles);
    if targets.is_empty() {
        return false;
    }

    // Skip addresses already covered (user breakpoints, or rows just re-armed by
    // reapply_breakpoints_for_module). Inserting as we go also dedups within this batch.
    let mut seen = existing_breakpoint_addresses(session);

    let mut planted = false;
    for (address, group, name) in targets {
        if !seen.insert(address) {
            continue;
        }
        add_software_breakpoint(session, app_handle_clone, pid, address, Some(group.to_string()), Some(name), true, true, None);
        planted = true;
    }

    planted
}

/// Reconcile the settings-driven auto breakpoints across ALL loaded modules against the
/// current settings. Invoked when the user toggles an entry/TLS setting mid-session:
/// removes auto rows whose category is now disabled (so stale rows don't linger in the
/// list) and plants auto rows for categories now enabled on already-loaded modules.
/// Un-hit auto rows only — hit ones are already gone. Never persisted.
pub(crate) fn process_sync_auto_breakpoints(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
) {
    let gate = module_breakpoints::gate(&session.state);
    let _guard = gate.lock().unwrap();
    if !can_mutate_live(session, pid) { return; }
    let _activity = session.state.lock().unwrap().activity.begin(crate::activity::ActivityKind::ModuleBreakpoints);
    let toggles = read_auto_settings(session, app_handle_clone);

    // Desired address -> (group, name) across every loaded module. Empty when all
    // toggles are off — only stale removal can change anything then.
    let mut desired: std::collections::HashMap<u64, (&'static str, String)> = std::collections::HashMap::new();
    if toggles.any() {
        let modules: Vec<(u64, String)> = {
            let state = session.state.lock().unwrap();
            state.modules.iter().filter(|m| !state.breakpoint_modules.auto_is_deferred(m.base))
                .map(|m| (m.base, m.name.clone())).collect()
        };
        for (base, path) in &modules {
            for (address, group, name) in module_auto_targets(session, pid, *base, path, toggles) {
                desired.entry(address).or_insert((group, name));
            }
        }
    }

    // Remove auto rows no longer desired (disarm active ones on the server first).
    let stale_ids: Vec<String> = {
        let state = session.state.lock().unwrap();
        state.breakpoints.iter()
            .filter(|bp| bp.auto && !desired.contains_key(&bp.address))
            .map(|bp| bp.id.clone())
            .collect()
    };
    let mut changed = false;
    for id in &stale_ids {
        changed |= apply_remove_breakpoint(session, pid, id);
    }

    // Add desired targets not already covered by a breakpoint row.
    let mut seen = existing_breakpoint_addresses(session);
    for (address, (group, name)) in desired {
        if !seen.insert(address) {
            continue;
        }
        add_software_breakpoint(session, app_handle_clone, pid, address, Some(group.to_string()), Some(name), true, true, None);
        changed = true;
    }

    if changed {
        emit_breakpoints_event(session, app_handle_clone);
    }
}

/// Processes a toggle breakpoint request. When adding a new breakpoint, `single_shot`
/// arms it as a one-shot (auto-removed on first hit).
pub(crate) fn process_toggle_breakpoint(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    address: u64,
    single_shot: bool,
) {
    if address == 0 { return; }
    let gate = module_breakpoints::gate(&session.state);
    let _guard = gate.lock().unwrap();
    if !can_mutate_live(session, pid) { return; }
    let owner = {
        let state = session.state.lock().unwrap();
        state.breakpoints.iter().find(|bp| bp.address == address).map(|bp| bp.id.clone())
    };
    if let Some(id) = owner {
        apply_remove_breakpoint(session, pid, &id);
    } else {
        let symbol = display_symbols(session, pid, vec![address]).next().flatten();
        add_software_breakpoint(session, app_handle_clone, pid, address, None, None, false, single_shot, symbol);
    }

    emit_breakpoints_event(session, app_handle_clone);
    persist_breakpoints(&session.state);
}

/// Processes a batch set-breakpoints request: arm a software breakpoint at each address,
/// tagging every new row with `group`. Addresses that already have a breakpoint are
/// skipped (idempotent). Emits + persists once at the end.
pub(crate) fn process_set_breakpoints(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    addresses: &[u64],
    group: Option<String>,
    single_shot: bool,
) {
    let mut seen = existing_breakpoint_addresses(session);
    let pending: Vec<_> = addresses.iter().copied().filter(|&addr| addr != 0 && seen.insert(addr)).collect();
    let symbols = display_symbols(session, pid, pending.clone());
    let gate = module_breakpoints::gate(&session.state);
    let _guard = gate.lock().unwrap();
    if !can_mutate_live(session, pid) { return; }
    let mut seen = existing_breakpoint_addresses(session);
    for (address, symbol) in pending.into_iter().zip(symbols) {
        if seen.insert(address) {
            add_software_breakpoint(session, app_handle_clone, pid, address, group.clone(), None, false, single_shot, symbol);
        }
    }

    emit_breakpoints_event(session, app_handle_clone);
    persist_breakpoints(&session.state);
}

fn can_mutate_live(session: &DebugSession, pid: u32) -> bool {
    let state = session.state.lock().unwrap();
    matches!(state.status, SessionStatusUI::Running | SessionStatusUI::Paused | SessionStatusUI::Open)
        && state.current_event.as_ref().map(|event| event.pid()).or(state.open_pid) == Some(pid)
}

pub(super) fn disarm_software(
    session: &mut DebugSession, pid: u32, address: u64, mapping: Option<(u64, u64)>,
) -> Result<bool, String> {
    if let Some((base, token)) = mapping {
        session.remove_module_breakpoint(pid, base, token, address).map_err(|error| error.to_string())
    } else {
        remove_bp_of_kind(session, pid, address, "software").map(|()| true)
    }
}

fn disarm_row(session: &mut DebugSession, pid: u32, bp: &BreakpointInfo) -> Result<(), String> {
    if bp.bp_kind == "software" {
        disarm_software(session, pid, bp.address, bp.trap_mapping).map(|_| ())
    } else {
        remove_bp_of_kind(session, pid, bp.address, &bp.bp_kind)
    }
}

fn disarm_failed(session: &DebugSession, id: &str, error: &str) {
    warn!("Could not disarm breakpoint {id}: {error}");
    let mut state = session.state.lock().unwrap();
    if let Some(bp) = state.breakpoints.iter_mut().find(|bp| bp.id == id) {
        bp.binding_error = Some(format!("Could not disarm breakpoint: {error}"));
    }
}

/// Processes a remove breakpoint request
/// Core logic for removing a single breakpoint by id: disarm on the server if
/// active (kind-aware), drop the row. No emit/persist — callers batch that.
/// Returns true if a row was removed.
fn apply_remove_breakpoint(session: &mut DebugSession, pid: u32, breakpoint_id: &str) -> bool {
    let bp_info = {
        let state = session.state.lock().unwrap();
        state.breakpoints.iter().find(|bp| bp.id == breakpoint_id).cloned()
    };
    let bp = match bp_info {
        Some(bp) => bp,
        None => return false,
    };

    if bp.is_active {
        if let Err(e) = disarm_row(session, pid, &bp) {
            disarm_failed(session, breakpoint_id, &e);
            return false;
        }
    }
    {
        let mut state = session.state.lock().unwrap();
        state.breakpoints.retain(|b| b.id != breakpoint_id);
    }
    info!("Removed breakpoint {}", breakpoint_id);
    true
}

pub(crate) fn process_remove_breakpoint(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    breakpoint_id: &str,
) {
    let gate = module_breakpoints::gate(&session.state);
    let _guard = gate.lock().unwrap();
    if !can_mutate_live(session, pid) { return; }
    apply_remove_breakpoint(session, pid, breakpoint_id);

    emit_breakpoints_event(session, app_handle_clone);
    persist_breakpoints(&session.state);
}

/// Processes a batch remove breakpoints request (single event + persist at the end)
pub(crate) fn process_remove_breakpoints(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    breakpoint_ids: &[String],
) {
    let gate = module_breakpoints::gate(&session.state);
    let _guard = gate.lock().unwrap();
    if !can_mutate_live(session, pid) { return; }
    for breakpoint_id in breakpoint_ids {
        apply_remove_breakpoint(session, pid, breakpoint_id);
    }

    emit_breakpoints_event(session, app_handle_clone);
    persist_breakpoints(&session.state);
}

/// Core logic for enabling/disabling a single breakpoint (no emit/persist).
fn apply_enable_breakpoint(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    breakpoint_id: &str,
    enabled: bool,
) -> bool {
    let bp_info = {
        let state = session.state.lock().unwrap();
        state.breakpoints.iter().find(|bp| bp.id == breakpoint_id).cloned()
    };

    if let Some(bp) = bp_info {
        if bp.module_target.is_some() {
            if !enabled && bp.is_active {
                if let Err(error) = disarm_row(session, pid, &bp) {
                    disarm_failed(session, breakpoint_id, &error);
                    return false;
                }
            }
            let mut state = session.state.lock().unwrap();
            if let Some(b) = state.breakpoints.iter_mut().find(|b| b.id == breakpoint_id) {
                b.enabled = enabled;
                if !enabled {
                    b.is_active = false;
                    b.binding_error = None;
                }
            }
            return enabled && !bp.is_active;
        }
        let address = if bp.address == 0 && enabled {
            let state = session.state.lock().unwrap();
            super::helpers::find_module_by_name(&state, &bp.module_name)
                .and_then(|m| m.base.checked_add(bp.module_offset))
                .unwrap_or(0)
        } else {
            bp.address
        };

        if enabled && !bp.is_active && address != 0 {
            let collision = session.state.lock().unwrap().breakpoints.iter().any(|b| b.id != breakpoint_id && b.address == address);
            let set_result = if collision {
                Err("Address already has a breakpoint".into())
            } else {
                arm_bp_of_kind(session, pid, address, &bp.bp_kind, bp.hw_type.as_deref(), bp.hw_size, bp.single_shot, None)
            };
            match set_result {
                Ok(()) => {
                    // An explicit enable accepts the module file as it is now —
                    // refresh the recorded identity (see reapply invalidation).
                    let module_fingerprint = module_fingerprint_at(session, address);
                    let mut state = session.state.lock().unwrap();
                    if let Some(b) = state.breakpoints.iter_mut().find(|b| b.id == breakpoint_id) {
                        b.enabled = true;
                        b.is_active = true;
                        b.address = address;
                        b.binding_error = None;
                        if module_fingerprint.is_some() {
                            b.module_fingerprint = module_fingerprint;
                        }
                    }
                }
                Err(e) => {
                    let msg = format!("Failed to enable breakpoint at 0x{:X}: {}", address, e);
                    warn!("{}", msg);
                    if let Some(ref handle) = app_handle_clone {
                        crate::ui_logger::log_error(handle, &msg, None);
                        crate::ui_logger::toast_error(handle, &msg);
                    }
                    let mut state = session.state.lock().unwrap();
                    if let Some(b) = state.breakpoints.iter_mut().find(|b| b.id == breakpoint_id) {
                        b.enabled = true;
                        b.binding_error = Some(e);
                    }
                }
            }
        } else if !enabled && bp.is_active {
            if let Err(error) = disarm_row(session, pid, &bp) {
                disarm_failed(session, breakpoint_id, &error);
                return false;
            }
            let mut state = session.state.lock().unwrap();
            if let Some(b) = state.breakpoints.iter_mut().find(|b| b.id == breakpoint_id) {
                b.enabled = false;
                b.is_active = false;
            }
        } else {
            let mut state = session.state.lock().unwrap();
            if let Some(b) = state.breakpoints.iter_mut().find(|b| b.id == breakpoint_id) {
                b.enabled = enabled;
            }
        }
    }
    false
}

/// Processes an enable/disable breakpoint request
pub(crate) fn process_enable_breakpoint(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    breakpoint_id: &str,
    enabled: bool,
) {
    let gate = module_breakpoints::gate(&session.state);
    let guard = gate.lock().unwrap();
    if !can_mutate_live(session, pid) { return; }
    let deferred = apply_enable_breakpoint(session, app_handle_clone, pid, breakpoint_id, enabled);
    emit_breakpoints_event(session, app_handle_clone);
    persist_breakpoints(&session.state);
    drop(guard);
    if deferred {
        module_breakpoints::reconcile_enabled(session, app_handle_clone, pid, &[breakpoint_id.into()], true);
    }
}

/// Processes an enable/disable breakpoint group request
pub(crate) fn process_enable_breakpoint_group(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    group: &str,
    enabled: bool,
) {
    let gate = module_breakpoints::gate(&session.state);
    let guard = gate.lock().unwrap();
    if !can_mutate_live(session, pid) { return; }
    let bp_ids: Vec<String> = {
        let state = session.state.lock().unwrap();
        state.breakpoints.iter()
            .filter(|bp| bp.group.as_deref() == Some(group))
            .map(|bp| bp.id.clone())
            .collect()
    };
    let deferred: Vec<_> = bp_ids.into_iter().filter(|id| apply_enable_breakpoint(session, app_handle_clone, pid, id, enabled)).collect();

    emit_breakpoints_event(session, app_handle_clone);
    persist_breakpoints(&session.state);
    drop(guard);
    if !deferred.is_empty() {
        module_breakpoints::reconcile_enabled(session, app_handle_clone, pid, &deferred, true);
    }
}

/// Processes an update breakpoint (name/group) request
pub(crate) fn process_update_breakpoint(
    session: &DebugSession,
    app_handle_clone: &Option<AppHandle>,
    breakpoint_id: &str,
    name: Option<String>,
    group: Option<String>,
) {
    // Metadata-only, so the state-only path is the whole operation.
    if let Some(handle) = app_handle_clone {
        update_breakpoint_offline(&session.state, handle, breakpoint_id, name, group);
    }
}

/// Re-resolve source file/line for a module's active breakpoints and, if any
/// changed, emit + persist. Called after a manual PDB finishes loading
/// asynchronously (see `reapply_symbols_for_module`) and when a line table that
/// was still being parsed lands (`schedule_source_line_refresh`), so breakpoints
/// that were applied before then pick up their source lines.
///
/// Waits for the line table, so it is for a background thread with its own
/// OOB client — never the session thread.
pub(crate) fn refresh_breakpoint_source_lines_for_module(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    module_name: &str,
) {
    let targets: Vec<(String, u64)> = {
        let state = session.state.lock().unwrap();
        state.breakpoints.iter()
            .filter(|bp| bp.is_active && bp.address != 0 && state.module_names().equal(&bp.module_name, module_name))
            .map(|bp| (bp.id.clone(), bp.address))
            .collect()
    };
    if targets.is_empty() {
        return;
    }

    let lines: Vec<_> = targets.into_iter().map(|(bp_id, addr)| {
        let (source_file, source_line) = match session.resolve_address_to_line(pid, addr) {
            Ok(Some(info)) => (Some(info.file.path), Some(info.line_entry.line_start)),
            _ => (None, None),
        };
        (bp_id, addr, source_file, source_line)
    }).collect();
    let gate = module_breakpoints::gate(&session.state);
    let _guard = gate.lock().unwrap();
    let mut state = session.state.lock().unwrap();
    let mut changed = false;
    for (bp_id, addr, source_file, source_line) in lines {
        if let Some(bp) = state.breakpoints.iter_mut().find(|b| b.id == bp_id && b.is_active && b.address == addr) {
            if bp.source_file != source_file || bp.source_line != source_line {
                bp.source_file = source_file;
                bp.source_line = source_line;
                changed = true;
            }
        }
    }
    drop(state);

    if changed {
        emit_breakpoints_event(session, app_handle_clone);
        persist_breakpoints(&session.state);
    }
}

/// Re-apply breakpoints for a newly loaded module.
///
/// Before arming, each persisted breakpoint's recorded module-file fingerprint is
/// compared against the file on disk now: a rebuilt/updated binary invalidates the
/// stored RVAs (they may land mid-instruction), so mismatching breakpoints are
/// auto-disabled with a warning instead of being armed at wrong locations. The
/// fingerprint is refreshed on that pass, so explicitly re-enabling a row accepts
/// the new binary.
pub(crate) fn reapply_breakpoints_for_module(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    module_name: &str,
    module_base: u64,
) -> bool {
    let (breakpoints_to_apply, module_path, run) = {
        let state = session.state.lock().unwrap();
        if state.linux_guest.is_some() { return false; } // Raw-address rows never bind in a managed run.
        let rows = state.breakpoints.iter()
            .filter(|bp| bp.module_target.is_none() && !bp.is_active
                && (bp.address == 0 || bp.address.checked_sub(bp.module_offset) == Some(module_base))
                && state.module_names().equal(&bp.module_name, module_name))
            .cloned()
            .collect::<Vec<_>>();
        if rows.is_empty() {
            return false;
        }
        let path = state.modules.iter().find(|m| m.base == module_base).map(|m| m.name.clone());
        (rows, path, state.activity.clone())
    };
    let _activity = run.begin(crate::activity::ActivityKind::ModuleBreakpoints);
    let current_fp = module_path.as_deref().and_then(|path| target_fingerprint(session, module_base, path));
    let guest = session.state.lock().unwrap().linux_guest.is_some();

    let mut invalidated: usize = 0;
    let mut changed = false;
    let mut fingerprints_changed = false;
    for snap in breakpoints_to_apply {
        let Some(addr) = module_base.checked_add(snap.module_offset).filter(|addr| *addr != 0) else { continue };
        if guest && current_fp.is_none() {
            if let Some(bp) = session.state.lock().unwrap().breakpoints.iter_mut().find(|bp| bp.id == snap.id) {
                let reason = "Guest module image unavailable; saved RVA not verified";
                changed |= bp.binding_error.as_deref() != Some(reason);
                bp.binding_error = Some(reason.into());
            }
            continue;
        }
        // Only a definite mismatch invalidates; an unknown side (legacy entry,
        // uninspectable file) keeps today's trust-the-RVA behavior.
        let stale = matches!((&snap.module_fingerprint, &current_fp), (Some(s), Some(c)) if s != c);
        if stale {
            let mut state = session.state.lock().unwrap();
            if let Some(bp) = state.breakpoints.iter_mut().find(|b| b.id == snap.id) {
                changed |= bp.enabled || bp.is_active || bp.address != addr
                    || bp.module_fingerprint != current_fp;
                fingerprints_changed = true;
                if bp.enabled {
                    invalidated += 1;
                }
                bp.enabled = false;
                bp.is_active = false;
                bp.address = addr;
                // Accept the new binary's identity so the warning fires once, not
                // on every future run; the row stays disabled until the user
                // re-enables it deliberately.
                bp.module_fingerprint = current_fp.clone();
                warn!("Breakpoint {} at {}+0x{:X} invalidated: module file changed on disk", bp.id, module_name, bp.module_offset);
            }
            continue;
        }

        let armed = if snap.enabled {
            let collision = session.state.lock().unwrap().breakpoints.iter().any(|bp| bp.id != snap.id && bp.address == addr && addr != 0);
            let result = if collision {
                Err("Address already has a breakpoint".into())
            } else {
                arm_bp_of_kind(session, pid, addr, &snap.bp_kind, snap.hw_type.as_deref(), snap.hw_size, snap.single_shot, None)
            };
            if let Err(error) = result {
                let mut state = session.state.lock().unwrap();
                if let Some(bp) = state.breakpoints.iter_mut().find(|bp| bp.id == snap.id) {
                    changed |= bp.binding_error.as_deref() != Some(error.as_str());
                    bp.binding_error = Some(error);
                }
                continue;
            }
            true
        } else {
            false
        };
        let (source_file, source_line) = resolve_source_line(session, app_handle_clone, pid, addr);
        let mut state = session.state.lock().unwrap();
        if let Some(bp) = state.breakpoints.iter_mut().find(|b| b.id == snap.id) {
            changed |= bp.address != addr || bp.is_active != armed
                || bp.source_file != source_file || bp.source_line != source_line;
            bp.address = addr;
            bp.source_file = source_file;
            bp.source_line = source_line;
            changed |= bp.binding_error.take().is_some();
            if bp.module_fingerprint.is_none() && current_fp.is_some() {
                fingerprints_changed = true;
                changed = true;
                bp.module_fingerprint = current_fp.clone();
            }
            if armed {
                bp.is_active = true;
                info!("Re-applied breakpoint {} at 0x{:X}", bp.id, addr);
            } else {
                info!("Resolved address for disabled breakpoint {} at 0x{:X}", bp.id, addr);
            }
        }
    }

    if invalidated > 0 {
        let msg = format!(
            "{} breakpoint{} in {} disabled: the module file changed on disk since {} saved",
            invalidated,
            if invalidated == 1 { "" } else { "s" },
            module_name,
            if invalidated == 1 { "it was" } else { "they were" },
        );
        warn!("{}", msg);
        if let Some(ref handle) = app_handle_clone {
            crate::ui_logger::log_warn(handle, &msg, None);
            crate::ui_logger::toast_error(handle, &msg);
        }
    }
    if fingerprints_changed {
        persist_breakpoints(&session.state);
    }
    changed
}

/// Processes a set hardware breakpoint request (breaks into the debugger on hit).
pub(crate) fn process_set_hardware_breakpoint(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    address: u64,
    hw_type_str: &str,
    hw_size_val: u8,
) {
    arm_hardware_at(session, app_handle_clone, pid, address, hw_type_str, hw_size_val, false);
}

/// Processes a start-watchpoint-trace request: arm a hardware watchpoint in silent
/// "find what reads/writes this address" mode. Same setup as a hardware breakpoint,
/// but the server records accessors and auto-continues instead of breaking; the
/// breakpoint row is tagged `bp_kind == "watchpoint"` (the frontend shows an
/// active watchpoint as "tracing").
pub(crate) fn process_start_watchpoint_trace(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    address: u64,
    hw_type_str: &str,
    hw_size_val: u8,
) {
    arm_hardware_at(session, app_handle_clone, pid, address, hw_type_str, hw_size_val, true);
}

/// Shared implementation for arming a hardware breakpoint (`is_trace == false`) or a
/// silent access trace (`is_trace == true`) at `address`.
fn arm_hardware_at(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    address: u64,
    hw_type_str: &str,
    hw_size_val: u8,
    is_trace: bool,
) {
    let kind_label = if is_trace { "access trace" } else { "hardware breakpoint" };

    if address == 0 { return; }
    let symbol = display_symbols(session, pid, vec![address]).next().flatten();
    let gate = module_breakpoints::gate(&session.state);
    let _guard = gate.lock().unwrap();
    if !can_mutate_live(session, pid) { return; }
    let owner = session.state.lock().unwrap().breakpoints.iter()
        .find(|bp| bp.address == address).map(|bp| (bp.id.clone(), bp.module_target.is_some()));
    if let Some((id, deferred)) = owner {
        if deferred {
            if let Some(handle) = app_handle_clone {
                crate::ui_logger::toast_error(handle, "Address already has a module breakpoint");
            }
            return;
        }
        if !apply_remove_breakpoint(session, pid, &id) {
            emit_breakpoints_event(session, app_handle_clone);
            return;
        }
    }

    let hw_type = match parse_hw_type(hw_type_str) {
        Some(t) => t,
        None => {
            error!("Invalid hardware breakpoint type: {}", hw_type_str);
            if let Some(ref handle) = app_handle_clone {
                crate::ui_logger::toast_error(handle, &format!("Invalid HW breakpoint type: {}", hw_type_str));
            }
            return;
        }
    };

    let hw_size = match parse_hw_size(hw_size_val) {
        Some(s) => s,
        None => {
            error!("Invalid hardware breakpoint size: {}", hw_size_val);
            if let Some(ref handle) = app_handle_clone {
                crate::ui_logger::toast_error(handle, &format!("Invalid HW breakpoint size: {} (must be 1, 2, 4, or 8)", hw_size_val));
            }
            return;
        }
    };

    let (module_name, module_offset) = {
        let state = session.state.lock().unwrap();
        let mut found = None;
        for m in &state.modules {
            let module_size = m.size.unwrap_or(0);
            if address >= m.base && (module_size == 0 || address < m.base + module_size) {
                let name = state.module_names().key(&m.name);
                found = Some((name, address - m.base));
                break;
            }
        }
        found.unwrap_or_else(|| ("unknown".to_string(), address))
    };

    let bp_id = uuid::Uuid::new_v4().to_string();
    let mut is_active = false;

    let arm_result = if is_trace {
        session.start_watchpoint_trace(pid, address, hw_type, hw_size)
    } else {
        session.set_hardware_breakpoint_at(pid, address, hw_type, hw_size, |_session, _pid, _tid, _addr| {
            Ok(joybug_core::protocol_io::BreakpointDecision::Keep)
        })
    };
    match arm_result {
        Ok(()) => {
            is_active = true;
            info!("Set {} at 0x{:X} ({}+0x{:X}, type={}, size={})", kind_label, address, module_name, module_offset, hw_type_str, hw_size_val);
        }
        Err(e) => {
            let msg = format!("Failed to set {} at 0x{:X}: {}", kind_label, address, e);
            error!("{}", msg);
            if let Some(ref handle) = app_handle_clone {
                crate::ui_logger::log_error(handle, &msg, None);
                crate::ui_logger::toast_error(handle, &msg);
            }
        }
    }

    let (source_file, source_line) = resolve_source_line(session, app_handle_clone, pid, address);

    let module_fingerprint = module_fingerprint_at(session, address);

    {
        let mut state = session.state.lock().unwrap();
        state.breakpoints.push(crate::state::BreakpointInfo {
            id: bp_id,
            address,
            module_name,
            module_offset,
            name: None,
            group: None,
            symbol,
            enabled: true,
            is_active,
            bp_kind: if is_trace { "watchpoint".to_string() } else { "hardware".to_string() },
            hw_type: Some(hw_type_str.to_string()),
            hw_size: Some(hw_size_val),
            source_file,
            source_line,
            auto: false,
            single_shot: false,
            module_fingerprint,
            module_target: None,
            binding_error: None,
            trap_mapping: None,
        });
    }

    emit_breakpoints_event(session, app_handle_clone);
    persist_breakpoints(&session.state);
}

/// Processes a stop-watchpoint-trace request: tear down the hardware watchpoint but
/// keep the breakpoint row (inactive) as a record. The collected accessors live in
/// the frontend panel, which retains them.
pub(crate) fn process_stop_watchpoint_trace(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    breakpoint_id: &str,
) {
    let gate = module_breakpoints::gate(&session.state);
    let _guard = gate.lock().unwrap();
    if !can_mutate_live(session, pid) { return; }
    let address = {
        let state = session.state.lock().unwrap();
        state.breakpoints.iter()
            .find(|bp| bp.id == breakpoint_id && bp.bp_kind == "watchpoint")
            .map(|bp| bp.address)
    };
    let Some(address) = address else {
        warn!("StopWatchpointTrace: no watchpoint with id {}", breakpoint_id);
        return;
    };

    if address != 0 {
        if let Err(e) = session.stop_watchpoint_trace(pid, address) {
            warn!("Failed to stop watchpoint trace at 0x{:X}: {}", address, e);
        }
    }

    {
        let mut state = session.state.lock().unwrap();
        if let Some(bp) = state.breakpoints.iter_mut().find(|bp| bp.id == breakpoint_id) {
            bp.is_active = false;
            // A stopped trace is inert: mark it disabled so a module reload does not
            // silently re-arm it (re-enable from the panel restarts collection).
            bp.enabled = false;
        }
    }
    info!("Stopped access trace (breakpoint {})", breakpoint_id);

    emit_breakpoints_event(session, app_handle_clone);
    persist_breakpoints(&session.state);
}

/// Mark breakpoints as inactive when their module is unloaded
pub(crate) fn deactivate_breakpoints_for_module(
    state: &mut SessionStateUI,
    module_base: u64,
) -> bool {
    let mut changed = false;
    for bp in &mut state.breakpoints {
        if bp.address != 0 && bp.address.checked_sub(bp.module_offset) == Some(module_base) {
            bp.is_active = false;
            bp.address = 0;
            bp.binding_error = None;
            bp.trap_mapping = None;
            changed = true;
            info!("Deactivated breakpoint {} (module at 0x{:X} unloaded)", bp.id, module_base);
        }
    }
    changed
}
