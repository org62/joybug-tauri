use std::sync::{Arc, Mutex};

use joybug_core::protocol_io::PdbLoadOutcome;
use tauri::{AppHandle, Emitter};
use tracing::{debug, error, info, warn};

use super::helpers::{module_key_at_base, ModuleNames};
use super::module_breakpoints::{self, Instance};
use super::types::{DebugSession, SymbolData};
use crate::state::{SessionStateUI, SymbolOverrideInfo};
use joybug_core::protocol_io::{ModuleSymbolStatus, SymbolLoadState};

fn same_override_image(over: &SymbolOverrideInfo, path: &str, windows: bool) -> bool {
    over.module_path.as_deref().is_some_and(|saved| module_breakpoints::equal_selector(saved, path, windows))
}

pub(super) fn override_for_image(state: &SessionStateUI, path: &str, short: &str, windows: bool) -> Option<SymbolOverrideInfo> {
    state.symbol_overrides.iter().find(|over| same_override_image(over, path, windows))
        .or_else(|| state.symbol_overrides.iter().find(|over| {
            over.module_path.is_none() && !over.force
                && module_breakpoints::equal_selector(&over.module_name, short, windows)
        }))
        .cloned()
}

/// Remember a manually loaded PDB for this image, not for every same-named DLL.
pub(crate) fn record_symbol_override(
    state_arc: &Arc<Mutex<SessionStateUI>>,
    module_base: u64,
    pdb_path: &str,
    force: bool,
) {
    let (store_key, overrides) = {
        let mut state = state_arc.lock().unwrap();
        let Some(path) = state.modules.iter().find(|module| module.base == module_base).map(|module| module.name.clone()) else {
            warn!("record_symbol_override: no module at base 0x{:X}", module_base);
            return;
        };
        let name = state.module_names().basename(&path);
        let windows = module_breakpoints::target_windows(&state).unwrap_or(cfg!(windows));
        state.symbol_overrides.retain(|over| !same_override_image(over, &path, windows)
            && !(over.module_path.is_none() && module_breakpoints::equal_selector(&over.module_name, name, windows)));
        state.symbol_overrides.push(SymbolOverrideInfo {
            module_name: name.to_owned(),
            module_path: Some(path),
            pdb_path: pdb_path.to_string(),
            force,
        });
        (state.target_store_key().into_owned(), state.symbol_overrides.clone())
    };
    crate::symbol_store::save_symbol_overrides(&store_key, &overrides);
}

/// Forget a module's persisted manual-PDB override (symbols unloaded by the
/// user). No-op when the base doesn't match a module or no override exists.
pub(crate) fn remove_symbol_override(state_arc: &Arc<Mutex<SessionStateUI>>, module_base: u64) {
    let saved = {
        let mut state = state_arc.lock().unwrap();
        let Some(path) = state.modules.iter().find(|module| module.base == module_base).map(|module| module.name.clone()) else {
            return;
        };
        let name = state.module_names().basename(&path);
        let windows = module_breakpoints::target_windows(&state).unwrap_or(cfg!(windows));
        let before = state.symbol_overrides.len();
        state.symbol_overrides.retain(|over| !same_override_image(over, &path, windows)
            && !(over.module_path.is_none() && module_breakpoints::equal_selector(&over.module_name, name, windows)));
        if state.symbol_overrides.len() == before {
            None
        } else {
            Some((state.target_store_key().into_owned(), state.symbol_overrides.clone()))
        }
    };
    if let Some((store_key, overrides)) = saved {
        crate::symbol_store::save_symbol_overrides(&store_key, &overrides);
    }
}

/// Run `mutate` over the in-memory failed-symbols list (lazily initialized
/// from the per-target store) and persist when it reports a change. The
/// in-memory mirror keeps the 1 Hz status poll off the disk entirely: the
/// store is read once per session, then written only on real transitions.
fn with_failed_symbols(
    state_arc: &Arc<Mutex<SessionStateUI>>,
    expected_target: Option<(u64, u32)>,
    mutate: impl FnOnce(&mut Vec<String>, ModuleNames) -> bool,
) {
    let saved = {
        let mut state = state_arc.lock().unwrap();
        if expected_target.is_some_and(|(run, pid)| state.activity.id() != run ||
            state.current_event.as_ref().map(|e| e.pid()).or(state.open_pid) != Some(pid)) { return; }
        if state.failed_symbols_cache.is_none() {
            let stored = crate::symbol_store::load_failed_symbols(&state.target_store_key());
            state.failed_symbols_cache = Some(stored);
        }
        let names = state.module_names();
        let changed = mutate(state.failed_symbols_cache.as_mut().unwrap(), names);
        changed.then(|| (state.target_store_key().into_owned(), state.failed_symbols_cache.as_ref().unwrap().clone()))
    };
    if let Some((store_key, modules)) = saved {
        crate::symbol_store::save_failed_symbols(&store_key, &modules);
    }
}

/// Keep the per-target failed-symbols store in sync with the live statuses:
/// newly failed downloads are remembered (so a restart won't re-try them),
/// modules that now have symbols are forgotten. Modules not in the current
/// status list (e.g. unloaded DLLs) keep their entries.
pub(crate) fn sync_failed_symbols(
    state_arc: &Arc<Mutex<SessionStateUI>>,
    run: u64,
    pid: u32,
    statuses: &[ModuleSymbolStatus],
) {
    with_failed_symbols(state_arc, Some((run, pid)), |stored, names| {
        let mut changed = false;
        for s in statuses {
            match &s.state {
                // ExportsOnly counts as failed here: the PDB is still missing,
                // and the deny entry must persist so the next session skips the
                // download (and gets the export fallback again).
                SymbolLoadState::Failed { .. } | SymbolLoadState::ExportsOnly { .. } => {
                    let short = names.key(&s.module_path);
                    if !stored.contains(&short) {
                        stored.push(short);
                        changed = true;
                    }
                }
                // Nothing to forget while the list is empty — skips the
                // per-module allocation on the steady-state poll.
                SymbolLoadState::Loaded { .. } if !stored.is_empty() => {
                    let short = names.key(&s.module_path);
                    let before = stored.len();
                    stored.retain(|m| m != &short);
                    changed |= stored.len() != before;
                }
                _ => {}
            }
        }
        changed
    });
}

/// Drop a module's entry from the target's persisted failed-symbols store
/// (user retry), looked up by base in the session's module list.
pub(crate) fn forget_failed_symbol(state_arc: &Arc<Mutex<SessionStateUI>>, module_base: u64) {
    let Some(short) = ({
        let state = state_arc.lock().unwrap();
        module_key_at_base(&state, module_base)
    }) else {
        return;
    };
    with_failed_symbols(state_arc, None, |stored, _| {
        let before = stored.len();
        stored.retain(|m| m != &short);
        stored.len() != before
    });
}

/// Reload a persisted override off the session thread. Its mapping was marked
/// pending before the loader event could look at the automatic fallback table.
pub(crate) fn reapply_symbols_for_module(
    state: &Arc<Mutex<SessionStateUI>>,
    handle: &AppHandle,
    instance: Instance,
    over: SymbolOverrideInfo,
) {
    let state = state.clone();
    let handle = handle.clone();
    std::thread::spawn(move || {
        let result = (|| {
            let (mut client, pid) = crate::commands::create_oob_client(&state).map_err(|e| e.to_string())?;
            let Some(token) = module_breakpoints::server_token(&state, instance).filter(|_| pid == instance.pid) else {
                return Ok(None);
            };
            let outcome = client.load_pdb_from_path(pid, instance.base, &over.pdb_path, over.force, Some(token))
                .map_err(|e| e.to_string())?;
            Ok::<_, String>(Some((client, outcome)))
        })();
        module_breakpoints::finish_manual_symbols(&state, Some(&handle), instance);
        match result {
            Ok(Some((mut client, PdbLoadOutcome::Loaded { symbol_count }))) => {
                info!("Re-applied '{}' for {} ({} symbols)", over.pdb_path, over.module_name, symbol_count);
                if module_breakpoints::is_current(&state, instance) {
                    super::breakpoints::refresh_breakpoint_source_lines_for_module(
                        &mut client, &Some(handle), instance.pid, &over.module_name,
                    );
                }
            }
            Ok(Some((_, PdbLoadOutcome::Mismatch(_)))) => {
                warn!("Manual PDB '{}' for {} mismatched on restart; not loaded (force={})", over.pdb_path, over.module_name, over.force);
            }
            Ok(None) => {}
            Err(e) => warn!("Failed to re-apply manual PDB '{}' for {}: {}", over.pdb_path, over.module_name, e),
        }
    });
}

/// Processes a symbol search request and emits results to the frontend
pub(crate) fn process_symbol_search(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    pattern: &str,
    limit: u32,
) {
    debug!("📤 Processing symbol search request: pid={}, pattern='{}', limit={}", pid, pattern, limit);

    match session.find_symbols(pattern, limit as usize) {
        Ok(mut resolved_symbols) => {
            debug!("📥 Received {} symbols from find_symbols", resolved_symbols.len());

            // A WOW64 process maps both ntdlls (and other same-named pairs);
            // `ntdll!X` then resolves in both. Put the 32-bit address space
            // first so "first match" callers (breakpoints, goto) get the one
            // the target can actually execute.
            let arch = session.state.lock().unwrap().target_arch();
            if arch == joybug_core::interfaces::Architecture::X86 {
                resolved_symbols.sort_by_key(|s| s.va > arch.max_user_address());
            }

            let symbols: Vec<SymbolData> = resolved_symbols.iter().map(SymbolData::from_resolved).collect();

            if let Some(ref handle) = app_handle_clone {
                let session_id = {
                    let state = session.state.lock().unwrap();
                    state.id.clone()
                };

                #[derive(serde::Serialize)]
                struct SymbolSearchResult<'a> {
                    session_id: String,
                    pattern: &'a str,
                    symbols: &'a Vec<SymbolData>,
                }

                let result = SymbolSearchResult {
                    session_id,
                    pattern,
                    symbols: &symbols,
                };

                if let Err(e) = handle.emit("symbols-updated", &result) {
                    error!("Failed to emit symbols-updated event: {}", e);
                } else {
                    debug!("📡 Emitted symbols-updated event for pattern '{}'", pattern);
                }
            }
        }
        Err(e) => {
            error!("Failed to find symbols for pattern '{}': {}", pattern, e);

            if let Some(ref handle) = app_handle_clone {
                let session_id = {
                    let state = session.state.lock().unwrap();
                    state.id.clone()
                };

                #[derive(serde::Serialize)]
                struct SymbolSearchError<'a> {
                    session_id: String,
                    pattern: &'a str,
                    error: String,
                }

                let error_result = SymbolSearchError {
                    session_id,
                    pattern,
                    error: e.to_string(),
                };

                if let Err(emit_err) = handle.emit("symbols-error", &error_result) {
                    error!("Failed to emit symbols-error event: {}", emit_err);
                }
            }
        }
    }
}

/// Resolves symbols for all thread start addresses and emits results to the frontend
pub(crate) fn process_resolve_thread_symbols(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    event: &joybug_core::protocol_io::DebugEvent,
    threads: &[(u32, u64)],
    request_id: &str,
) {
    let pid = event.pid();

    // Non-blocking batch resolve, one round-trip for all threads: an address
    // in a module whose PDB is still parsing comes back `None` (shown as a raw
    // address) instead of stalling the debug loop — the threads panel
    // re-requests when `symbolsRefreshKey` flips, upgrading raw → named.
    let start_addresses: Vec<u64> = threads.iter().map(|(_, address)| *address).collect();
    let resolved = session
        .try_resolve_addresses_to_symbols(pid, start_addresses)
        .unwrap_or_else(|_| vec![None; threads.len()]);

    #[derive(serde::Serialize, Clone)]
    struct ThreadSymbolEntry {
        tid: u32,
        address: String,
        symbol_info: Option<String>,
        is_function: bool,
    }

    let mut entries: Vec<ThreadSymbolEntry> = Vec::new();

    for ((tid, address), resolved) in threads.iter().zip(resolved) {
        let (symbol_info, is_function) = match resolved {
            Some((module, sym, offset)) => {
                let short_module = crate::session::helpers::extract_module_name(&module);
                let display = crate::session::helpers::format_symbol(&short_module, &sym.name, offset);
                (Some(display), sym.is_function)
            }
            // A process's first thread starts at the image entry point, so this
            // is the row the PE pseudo-symbol names most often.
            None => (
                crate::session::pe_anchors::resolve_pseudo_symbol(session, pid, *address),
                true,
            ),
        };
        entries.push(ThreadSymbolEntry {
            tid: *tid,
            address: format!("0x{:X}", address),
            symbol_info,
            is_function,
        });
    }

    if let Some(ref handle) = app_handle_clone {
        let session_id = {
            let state = session.state.lock().unwrap();
            state.id.clone()
        };

        #[derive(serde::Serialize, Clone)]
        struct ThreadSymbolsResult<'a> {
            session_id: String,
            process_id: u32,
            request_id: &'a str,
            symbols: Vec<ThreadSymbolEntry>,
        }

        let result = ThreadSymbolsResult {
            session_id,
            process_id: pid,
            request_id,
            symbols: entries,
        };

        if let Err(e) = handle.emit("thread-symbols-updated", &result) {
            error!("Failed to emit thread-symbols-updated event: {}", e);
        }
    }
}

/// Processes a module extra info request and emits PE header data to the frontend
pub(crate) fn process_module_extra_info_request(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    module_base: u64,
) {
    debug!("📤 Processing module extra info request: pid={}, module_base=0x{:X}", pid, module_base);

    if let Some(ref handle) = app_handle_clone {
        let session_id = {
            let state = session.state.lock().unwrap();
            state.id.clone()
        };
        let module_base_str = format!("0x{:X}", module_base);

        match session.get_module_extra_info(pid, module_base) {
            Ok(info) => {
                debug!("📥 Received module extra info for 0x{:X}", module_base);

                #[derive(serde::Serialize)]
                struct ModuleExtraInfoResult {
                    session_id: String,
                    module_base: String,
                    info: joybug_core::pe_types::ModuleExtraInfo,
                }

                let result = ModuleExtraInfoResult {
                    session_id,
                    module_base: module_base_str,
                    info,
                };

                if let Err(e) = handle.emit("module-extra-info-updated", &result) {
                    error!("Failed to emit module-extra-info-updated event: {}", e);
                } else {
                    debug!("📡 Emitted module-extra-info-updated event for 0x{:X}", module_base);
                }
            }
            Err(e) => {
                error!("Failed to get module extra info: {}", e);

                #[derive(serde::Serialize)]
                struct ModuleExtraInfoError {
                    session_id: String,
                    module_base: String,
                    error: String,
                }

                let error_result = ModuleExtraInfoError {
                    session_id,
                    module_base: module_base_str,
                    error: e.to_string(),
                };

                if let Err(emit_err) = handle.emit("module-extra-info-error", &error_result) {
                    error!("Failed to emit module-extra-info-error event: {}", emit_err);
                }
            }
        }
    }
}
