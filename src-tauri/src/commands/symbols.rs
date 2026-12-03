use crate::error::{Error, Result};
use crate::session::module_breakpoints;
use crate::session::{UICommand, SymbolData};
use crate::state::SessionStatesMap;
use joybug_core::interfaces::DisassemblerProvider;
use joybug_core::protocol::LineInfoState;
use joybug_core::protocol_io::{PdbLoadOutcome, SymbolLoadState};
use super::types::{ModuleSymbolStatusData, PdbLoadResultData, PdbMismatchData};
use tauri::{ipc::Invoke, Manager, State};
use tracing::{debug, info, warn};

/// Per-module symbol load status. Pure OOB so it works while Running, Paused, or
/// non-invasively Open. Errors degrade to an empty list — this is advisory data
/// polled every second and must not toast-spam (it also keeps compatibility with
/// older external servers that don't know the request).
#[tauri::command]
pub fn get_session_symbol_status(
    session_id: String,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
) -> Result<Vec<ModuleSymbolStatusData>> {
    let session_arc = match super::get_session_arc(&session_id, &session_states) {
        Ok(arc) => arc,
        Err(_) => return Ok(Vec::new()),
    };
    let statuses = super::with_oob_client(&session_arc, &session_id, &oob_pool, |oob, pid| {
        oob.get_symbol_status(pid)
    });
    match super::flatten_oob(statuses) {
        Ok(statuses) => {
            // Sync while the statuses are still typed — the store must not
            // depend on the stringified UI representation below.
            crate::session::symbols::sync_failed_symbols(&session_arc, &statuses);
            let data: Vec<ModuleSymbolStatusData> = statuses.into_iter().map(|s| {
                let (status, symbol_count, error) = match s.state {
                    SymbolLoadState::Loaded { symbol_count } => ("loaded", Some(symbol_count), None),
                    SymbolLoadState::ExportsOnly { export_count, error } => {
                        ("exports_only", Some(export_count), Some(error))
                    }
                    SymbolLoadState::Loading => ("loading", None, None),
                    SymbolLoadState::Failed { error } => ("failed", None, Some(error)),
                    SymbolLoadState::NotRequested => ("not_requested", None, None),
                };
                ModuleSymbolStatusData {
                    module_path: s.module_path,
                    base_address: format!("0x{:X}", s.module_base),
                    status: status.to_string(),
                    symbol_count,
                    error,
                    pdb_path: s.pdb_path,
                    line_info: match s.line_info {
                        LineInfoState::NotLoaded => "none",
                        LineInfoState::Loading => "loading",
                        LineInfoState::Ready => "ready",
                    },
                }
            }).collect();
            Ok(data)
        }
        Err(e) => {
            warn!("Symbol status query failed for session {}: {}", session_id, e);
            Ok(Vec::new())
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) enum SymbolAction {
    Load { path: String, force: bool },
    Retry,
    Unload,
}

pub(crate) type SymbolResult = Result<Option<PdbLoadResultData>>;

impl SymbolAction {
    fn apply(&self, client: &mut crate::session::types::DebugSession, pid: u32, base: u64, token: Option<u64>) -> SymbolResult {
        let outcome = match self {
            Self::Retry => client.retry_symbol_load(pid, base).map(|()| None),
            Self::Unload => client.unload_module_symbols(pid, base).map(|()| None),
            Self::Load { path, force } => client.load_pdb_from_path(pid, base, path, *force, token).map(|outcome| Some(match outcome {
                PdbLoadOutcome::Loaded { symbol_count } => PdbLoadResultData { loaded: true, symbol_count: Some(symbol_count), mismatch: None },
                PdbLoadOutcome::Mismatch(m) => PdbLoadResultData {
                    loaded: false, symbol_count: None, mismatch: Some(PdbMismatchData {
                        pe_guid: m.pe_guid, pe_age: m.pe_age, pdb_guid: m.pdb_guid, pdb_age: m.pdb_age,
                    }),
                },
            })),
        };
        outcome.map_err(|e| Error::InternalCommunication(e.to_string()))
    }

    fn persist(&self, state: &std::sync::Arc<std::sync::Mutex<crate::state::SessionStateUI>>, base: u64, result: &Option<PdbLoadResultData>) {
        use crate::session::symbols;
        match self {
            Self::Load { path, force } if result.as_ref().is_some_and(|r| r.loaded) => symbols::record_symbol_override(state, base, path, *force),
            Self::Retry => symbols::forget_failed_symbol(state, base),
            Self::Unload => symbols::remove_symbol_override(state, base),
            _ => {}
        }
    }
}

fn stale() -> Error { Error::InvalidSessionState("Module mapping or paused session no longer exists".into()) }

/// Runs on the same paused queue as Go. An earlier resume drops trailing
/// commands from its batch; if this arrived after the drain, the next stop's
/// event count rejects it even if the process stopped at the same instruction.
pub(crate) fn change_paused_symbols(session: &mut crate::session::types::DebugSession, app: Option<&tauri::AppHandle>,
    instance: module_breakpoints::Instance, token: u64, pause: usize, action: SymbolAction) -> SymbolResult {
    let state = session.state.clone();
    let current = || {
        let s = state.lock().unwrap();
        s.guest_lifecycle.active() && s.events.len() == pause
            && s.breakpoint_modules.server_instance(instance.base) == Some((instance, token))
    };
    if !current() { return Err(stale()); }
    if session.get_module_mapping(instance.pid, instance.base).map_err(|e| Error::InternalCommunication(e.to_string()))?
        .is_none_or(|(_, actual, _)| actual != token) { return Err(stale()); }
    let started = module_breakpoints::begin_manual_symbols(&state, instance.base, instance.pid).ok_or_else(stale)?;
    let outcome = (|| {
        if started != instance || !current() { return Err(stale()); }
        let outcome = action.apply(session, instance.pid, instance.base, Some(token))?;
        let gate = module_breakpoints::gate(&state);
        let _guard = gate.lock().unwrap();
        if !current() { return Err(stale()); }
        action.persist(&state, instance.base, &outcome);
        Ok(outcome)
    })();
    module_breakpoints::finish_symbol_change(&state, app, started, !matches!(action, SymbolAction::Unload));
    outcome
}

pub(crate) fn load_module_pdb(invoke: Invoke) -> bool {
    symbol_control(invoke, "load_module_pdb", |invoke, name| Ok(SymbolAction::Load {
        path: super::ingress_arg(invoke, name, "pdbPath")?, force: super::ingress_arg(invoke, name, "force")?,
    }))
}
pub(crate) fn retry_module_symbols(invoke: Invoke) -> bool {
    symbol_control(invoke, "retry_module_symbols", |_, _| Ok(SymbolAction::Retry))
}
pub(crate) fn unload_module_symbols(invoke: Invoke) -> bool {
    symbol_control(invoke, "unload_module_symbols", |_, _| Ok(SymbolAction::Unload))
}

fn symbol_control(invoke: Invoke, name: &'static str,
    parse: impl FnOnce(&Invoke, &'static str) -> std::result::Result<SymbolAction, tauri::ipc::InvokeError>) -> bool {
    let args = (|| {
        let id: String = super::ingress_arg(&invoke, name, "sessionId")?;
        let base: String = super::ingress_arg(&invoke, name, "moduleBase")?;
        let scope: Option<String> = super::ingress_arg(&invoke, name, "guestScope")?;
        Ok((id, super::parse_hex_u64(&base, "module base")?, scope, parse(&invoke, name)?))
    })();
    let (id, base, scope, action) = match args { Ok(v) => v, Err(e) => { invoke.resolver.invoke_error(e); return true; } };
    let app = invoke.message.webview_ref().app_handle().clone();
    let state = match super::get_session_arc(&id, &app.state::<SessionStatesMap>()) {
        Ok(state) => state, Err(e) => { invoke.resolver.reject(e); return true; }
    };
    let mut s = state.lock().unwrap();
    if s.linux_guest.is_some() {
        if let SymbolAction::Load { path, force } = &action {
            if *force || !path.starts_with('/') || path.contains('\0') {
                invoke.resolver.reject("Select a matching debug file by its absolute guest path"); return true;
            }
        }
        let (reply, mut answer) = tokio::sync::mpsc::channel(1);
        let queued = (|| {
            if !matches!(s.status, crate::state::SessionStatusUI::Paused) { return Err(stale()); }
            let run = s.guest_lifecycle.active_run().ok_or_else(stale)?;
            let (instance, token) = s.breakpoint_modules.server_instance(base).ok_or_else(stale)?;
            if scope.as_deref() != Some(crate::guest_files::Mapping::scope_for(&run, token).as_str()) { return Err(stale()); }
            let command = UICommand::ChangeModuleSymbols { instance, token, pause: s.events.len(), action, reply };
            s.ui_sender.as_ref().ok_or_else(stale)?.send(command.into()).map_err(|_| stale())
        })();
        drop(s);
        if let Err(e) = queued { invoke.resolver.reject(e); return true; }
        invoke.resolver.respond_async(async move { answer.recv().await.ok_or_else(stale)?.map_err(Into::into) });
    } else {
        if scope.is_some() { invoke.resolver.reject(stale()); return true; }
        let pin = match s.guest_lifecycle.desktop_use() { Ok(pin) => pin, Err(e) => { invoke.resolver.reject(e); return true; } };
        drop(s);
        let pid = match super::oob_pid(&state) { Ok(pid) => pid, Err(e) => { invoke.resolver.reject(e); return true; } };
        let instance = if matches!(action, SymbolAction::Load { .. }) { module_breakpoints::begin_manual_symbols(&state, base, pid) } else { None };
        tauri::async_runtime::spawn_blocking(move || {
            let _pin = pin;
            let outcome = if matches!(action, SymbolAction::Load { .. }) {
                // A desktop Open session has no loader-event mapping; it still
                // supports manual PDBs through the original token-less path.
                let result = (|| {
                    let (mut client, actual_pid) = super::create_oob_client(&state)?;
                    if actual_pid != pid { return Err(stale()); }
                    let token = instance.map(|i| module_breakpoints::server_token(&state, i).ok_or_else(stale)).transpose()?;
                    let outcome = action.apply(&mut client, pid, base, token)?;
                    let gate = module_breakpoints::gate(&state);
                    let _guard = gate.lock().unwrap();
                    if instance.is_none_or(|i| module_breakpoints::is_current(&state, i)) { action.persist(&state, base, &outcome); }
                    Ok(outcome)
                })();
                if let Some(i) = instance { module_breakpoints::finish_manual_symbols(&state, Some(&app), i); }
                result
            } else {
                // Preserve desktop retry semantics: forget even a failed manual retry.
                if matches!(action, SymbolAction::Retry) { crate::session::symbols::forget_failed_symbol(&state, base); }
                super::with_oob_client(&state, &id, &app.state::<super::OobPool>(), |client, actual_pid| action.apply(client, actual_pid, base, None))
                    .and_then(|result| result).inspect(|outcome| {
                        if matches!(action, SymbolAction::Retry) { module_breakpoints::retry_symbols(&state, &app, base); }
                        else { action.persist(&state, base, outcome); }
                    })
            };
            invoke.resolver.respond(outcome.map_err(Into::into));
        });
    }
    true
}

#[tauri::command]
pub fn search_session_symbols(
    session_id: String,
    pattern: String,
    limit: Option<usize>,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<Vec<SymbolData>> {
    debug!("Searching for symbols in session {} with pattern '{}'", session_id, pattern);
    let limit_val = limit.unwrap_or(1000) as u32;
    // Both paths run `process_symbol_search`, which emits `symbols-updated`/`-error`.
    let handle = Some(app_handle);
    super::paused_or_oob(
        &session_id, &session_states, &oob_pool,
        UICommand::SearchSymbols { pattern: pattern.clone(), limit: limit_val },
        move |client, pid| crate::session::symbols::process_symbol_search(client, &handle, pid, &pattern, limit_val),
    )?;
    Ok(Vec::new())
}

/// Bytes + disassembly of the first instruction at one address, shown inline in
/// symbol-search result rows.
#[derive(serde::Serialize)]
pub struct SymbolPreviewData {
    /// Space-separated uppercase hex of the instruction bytes ("48 83 EC 28").
    pub bytes: String,
    /// "mnemonic op_str" of the decoded instruction.
    pub disasm: String,
}

impl SymbolPreviewData {
    pub(crate) fn from_instruction(instr: &joybug_core::interfaces::Instruction) -> Self {
        Self {
            bytes: crate::session::helpers::hex_join(&instr.bytes),
            disasm: if instr.op_str.is_empty() {
                instr.mnemonic.clone()
            } else {
                format!("{} {}", instr.mnemonic, instr.op_str)
            },
        }
    }
}

/// Preview the first instruction at each address over the pooled live OOB client
/// (works Paused, Running, and non-invasive Open). Each round trip is a plain
/// memory read; decoding happens locally so the server does no per-address
/// symbolization work. Returns None per address that can't be read/decoded.
/// Used by the Symbols panel to enrich the visible search result rows; async so
/// the round trips stay off the main thread.
#[tauri::command]
pub fn disassemble_preview_batch(
    session_id: String,
    addresses: Vec<String>,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
) -> Result<Vec<Option<SymbolPreviewData>>> {
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    let arch = super::get_session_arch(&session_arc);
    let disassembler = joybug_core::windows_platform::disassembler::CapstoneDisassembler::new()
        .map_err(|e| Error::InvalidParameter(format!("Disassembler init failed: {:?}", e)))?;
    super::with_oob_client(&session_arc, &session_id, &oob_pool, |client, pid| {
        addresses
            .iter()
            .take(256)
            .map(|s| {
                let addr = super::parse_hex_u64(s, "address").ok()?;
                // 16 bytes bound any single x64/ARM64 instruction.
                let bytes = client.read_memory(pid, addr, 16).ok()?;
                let instr = disassembler.disassemble_single(arch, &bytes, addr).ok().flatten()?;
                Some(SymbolPreviewData::from_instruction(&instr))
            })
            .collect()
    })
}

/// Every symbol (PDB or export) whose address lies in `[start, start + size)`,
/// ascending by address — the hex view's "show symbols" rows. Pooled live OOB
/// client, so it works Paused, Running, and non-invasive Open; the core answers
/// without waiting on in-flight symbol loads (the view re-requests when
/// `symbolsRefreshKey` flips). A symbol-side error degrades to an empty list:
/// this is advisory decoration and must never toast.
#[tauri::command]
pub fn get_symbols_in_range(
    session_id: String,
    start: String,
    size: u32,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
) -> Result<Vec<SymbolData>> {
    // A 32 KiB window is at most 2048 hex rows; this bounds the payload when a
    // private-symbol PDB has more names than the window has rows.
    const MAX_SYMBOLS: usize = 8192;
    let start = super::parse_hex_u64(&start, "start")?;
    let session_arc = super::get_session_arc(&session_id, &session_states)?;
    super::with_oob_client(&session_arc, &session_id, &oob_pool, |client, pid| {
        match client.symbols_in_range(pid, start, size as u64, MAX_SYMBOLS) {
            Ok(symbols) => symbols.iter().map(SymbolData::from_resolved).collect(),
            Err(e) => {
                debug!("symbols_in_range(0x{:X}, {}) failed: {}", start, size, e);
                Vec::new()
            }
        }
    })
}

#[tauri::command]
pub fn request_resolve_thread_symbols(
    session_id: String,
    threads: Vec<(u32, String)>,
    request_id: String,
    session_states: State<'_, SessionStatesMap>,
) -> Result<()> {
    let threads = threads.into_iter()
        .map(|(tid, address)| super::parse_hex_u64(&address, "thread Entry").map(|address| (tid, address)))
        .collect::<Result<Vec<_>>>()?;
    super::send_paused_command(&session_id, &session_states, UICommand::ResolveThreadSymbols { threads, request_id })?;
    info!("Resolve thread symbols request sent for session {}", session_id);
    Ok(())
}

#[tauri::command]
pub fn request_thread_callstack(
    session_id: String,
    tid: u32,
    preview: bool,
    request_id: String,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let handle = Some(app_handle);
    super::paused_or_oob(&session_id, &session_states, &oob_pool, UICommand::GetThreadCallStack { tid, preview, request_id: request_id.clone() }, |client, pid| {
        crate::session::callstack::process_thread_callstack_request(client, &handle, pid, tid, preview, &request_id);
    })?;
    info!("Thread callstack processed for session {}, tid {}", session_id, tid);
    Ok(())
}

#[tauri::command]
pub fn request_session_callstack(
    session_id: String,
    session_states: State<'_, SessionStatesMap>,
) -> Result<()> {
    super::send_paused_command(&session_id, &session_states, UICommand::GetCallStack)?;
    info!("Request for call stack sent for session {}", session_id);
    Ok(())
}
