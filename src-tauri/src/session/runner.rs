use crate::error::{Error, Result};
use crate::settings::SettingsState;
use crate::state::{SessionStateUI, SessionStatusUI};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager};
use tracing::{debug, error, info, warn};

use super::bookmarks::reapply_bookmarks_for_module;
use super::breakpoints::{apply_auto_module_breakpoints, deactivate_breakpoints_for_module, emit_breakpoints_event, reapply_breakpoints_for_module};
use super::patches::{deactivate_patches_for_module, emit_patches_event, reapply_patches_for_module};
use super::dispatch::handle_ui_commands;
use super::helpers::update_session_from_event;
use super::module_breakpoints::{self, Instance, Pass};
use super::symbols::{override_for_image, reapply_symbols_for_module};
use super::types::DebugSession;

/// Module work runs once per event, before the pause decision. A persisted
/// override is marked in flight before any lookup can use the fallback table.
#[derive(Default)]
struct ModuleEventBreakpoints {
    pass: Pass,
    unloaded: Option<String>,
    follow_up: Option<(Instance, Option<crate::state::SymbolOverrideInfo>)>,
}

impl ModuleEventBreakpoints {
    fn start_symbol_work(&self, session: &DebugSession, handle: &AppHandle) {
        let Some((instance, manual)) = &self.follow_up else { return };
        if let Some(manual) = manual {
            reapply_symbols_for_module(&session.state, handle, *instance, manual.clone());
        } else if self.pass.loading {
            module_breakpoints::schedule(&session.state, Some(handle), *instance, true);
        }
    }
}

fn handle_event_breakpoints(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    event: &joybug_core::protocol_io::DebugEvent,
) -> Option<ModuleEventBreakpoints> {
    use joybug_core::protocol_io::DebugEvent;
    let (name, base) = match event {
        DebugEvent::DllLoaded { dll_name, base_of_dll, .. } => (dll_name.as_deref(), *base_of_dll),
        DebugEvent::ProcessCreated { image_file_name, base_of_image, .. } => (image_file_name.as_deref(), *base_of_image),
        DebugEvent::DllUnloaded { base_of_dll, .. } => {
            let gate = module_breakpoints::gate(&session.state);
            let guard = gate.lock().unwrap();
            let mut state = session.state.lock().unwrap();
            if matches!(state.status, SessionStatusUI::Stopped) {
                return None;
            }
            let unloaded = get_unloaded_module_name(&state, event);
            if let (Some(app), Ok(Some(mapping))) = (app_handle_clone, crate::guest_files::Mapping::for_base(&state, *base_of_dll)) {
                let _ = app.emit("guest-module-unloaded", serde_json::json!({
                    "session_id":state.id,"base":format!("{:#x}",base_of_dll),"scope":mapping.scope()
                }));
            }
            state.breakpoint_modules.unloaded(*base_of_dll);
            let mut changed = deactivate_breakpoints_for_module(&mut state, *base_of_dll);
            if let Some(name) = &unloaded {
                let short = state.module_names().basename(name);
                deactivate_patches_for_module(&mut state, short);
            }
            state.current_event = Some(event.clone());
            update_session_from_event(&mut state, event);
            let (diagnostics_changed, unambiguous) = unloaded.as_deref()
                .map(|path| module_breakpoints::unloaded_diagnostics(&mut state, path))
                .unwrap_or_default();
            changed |= diagnostics_changed;
            drop(state);
            drop(guard);
            let (mut pass, follow_up) = if let Some((instance, ids)) = unambiguous {
                let pass = module_breakpoints::on_unique_after_unload(session, app_handle_clone.as_ref(), instance, &ids);
                (pass, Some((instance, None)))
            } else {
                (Pass::default(), None)
            };
            pass.changed |= changed;
            return Some(ModuleEventBreakpoints { pass, unloaded, follow_up });
        }
        _ => return None,
    };
    let pid = event.pid();
    let (names, managed) = {
        let state = session.state.lock().unwrap();
        (state.module_names(), state.linux_guest.is_some())
    };
    let short = names.basename(name.unwrap_or("<unknown>"));
    // Capture the server token while this exact loader event holds the target.
    // A later OOB lookup must not adopt a reused base, even for the same file.
    let (server_mapping, file_identity) = session.get_module_mapping_and_file(pid, base).unwrap_or_else(|error| {
        debug!("Could not identify module mapping at {base:#x}: {error}");
        (None, None)
    });
    let attached = matches!(event, DebugEvent::ProcessCreated { .. }) && {
        let state = session.state.lock().unwrap();
        state.attach_pid.is_some() && state.breakpoints.iter().any(|bp| bp.module_target.is_some())
    };
    let inventory = attached.then(|| session.list_mapped_modules(pid)).transpose().unwrap_or_else(|error| {
        warn!("Could not inspect attached module inventory: {error}");
        None
    });
    let gate = module_breakpoints::gate(&session.state);
    let guard = gate.lock().unwrap();
    let (instance, manual) = {
        let mut state = session.state.lock().unwrap();
        if matches!(state.status, SessionStatusUI::Stopped) {
            return None;
        }
        state.current_event = Some(event.clone());
        update_session_from_event(&mut state, event);
        if let Some(inventory) = inventory {
            state.breakpoint_modules.attach_inventory = inventory;
        }
        let path = server_mapping.as_ref().map(|(module, _, _)| module.name.as_str()).or(name);
        let windows = server_mapping.as_ref().map(|(_, _, windows)| *windows)
            .or_else(|| module_breakpoints::target_windows(&state)).unwrap_or(cfg!(windows));
        let manual = path.and_then(|path| override_for_image(&state, path, short, windows));
        let instance = state.breakpoint_modules.loaded(pid, base, name, manual.is_some(), server_mapping);
        state.breakpoint_modules.set_file_identity(instance, file_identity);
        (instance, manual)
    };
    // Patches read real binary bytes; traps must save the patched instruction.
    let changed = if managed {
        // Only the mapping-checked named reconciliation below arms guest traps.
        false
    } else {
        reapply_patches_for_module(session, pid, short, base);
        reapply_breakpoints_for_module(session, app_handle_clone, pid, short, base)
    };
    drop(guard);

    let mut pass = module_breakpoints::on_load(session, app_handle_clone.as_ref(), instance);
    pass.changed |= changed;
    if !managed {
        let _guard = gate.lock().unwrap();
        if module_breakpoints::is_current(&session.state, instance) {
            if pass.unresolved_enabled_name.is_some() && (pass.loading || manual.is_some()) {
                module_breakpoints::defer_auto(&session.state, instance);
            } else {
                pass.changed |= apply_auto_module_breakpoints(session, app_handle_clone, pid, base);
            }
        }
    }
    if !managed { reapply_bookmarks_for_module(session, pid, short); }
    Some(ModuleEventBreakpoints { pass, unloaded: None, follow_up: Some((instance, manual)) })
}

/// Emit module loaded/unloaded frontend events with logging.
fn emit_dll_events(
    handle: &AppHandle,
    session_id: &str,
    event: &joybug_core::protocol_io::DebugEvent,
    unloaded_module_name: Option<String>,
    pause_notice: bool,
) {
    match event {
        joybug_core::protocol_io::DebugEvent::DllUnloaded { pid, tid, base_of_dll } => {
            #[derive(serde::Serialize)]
            struct DllUnloadedEvent {
                session_id: String,
                pid: u32,
                tid: u32,
                base_of_dll: u64,
                dll_name: Option<String>,
            }
            let payload = DllUnloadedEvent {
                session_id: session_id.to_string(),
                pid: *pid,
                tid: *tid,
                base_of_dll: *base_of_dll,
                dll_name: unloaded_module_name,
            };
            if let Err(e) = handle.emit("dll-unloaded", &payload) {
                error!("Failed to emit dll-unloaded event: {}", e);
            } else {
                debug!("📡 Emitted dll-unloaded event for base 0x{:X}", base_of_dll);
            }
            let message = match &payload.dll_name {
                Some(name) => format!("Module unloaded: {} @ 0x{:X}", name, base_of_dll),
                None => format!("Module unloaded @ 0x{:X}", base_of_dll),
            };
            crate::ui_logger::log_info(handle, &message, Some(session_id.to_string()));
            // The frontend dispatcher coalesces bursts of these into a summary toast.
            crate::ui_logger::toast_info(handle, &message);
        }
        joybug_core::protocol_io::DebugEvent::DllLoaded { pid, tid, dll_name, base_of_dll, size_of_dll } => {
            #[derive(serde::Serialize)]
            struct DllLoadedEvent<'a> {
                session_id: String,
                pid: u32,
                tid: u32,
                dll_name: &'a str,
                base_of_dll: u64,
                size_of_dll: Option<u64>,
            }
            let name = dll_name.as_deref().unwrap_or("<unknown>");
            let payload = DllLoadedEvent {
                session_id: session_id.to_string(),
                pid: *pid,
                tid: *tid,
                dll_name: name,
                base_of_dll: *base_of_dll,
                size_of_dll: *size_of_dll,
            };
            if let Err(e) = handle.emit("dll-loaded", &payload) {
                error!("Failed to emit dll-loaded event: {}", e);
            } else {
                debug!("📡 Emitted dll-loaded event for base 0x{:X}", base_of_dll);
            }
            let message = match size_of_dll {
                Some(sz) => format!("Module loaded: {} @ 0x{:X} (size: 0x{:X})", name, base_of_dll, sz),
                None => format!("Module loaded: {} @ 0x{:X}", name, base_of_dll),
            };
            crate::ui_logger::log_info(handle, &message, Some(session_id.to_string()));
            // The frontend dispatcher coalesces bursts of these into a summary toast.
            if !pause_notice {
                crate::ui_logger::toast_info(handle, &message);
            }
        }
        _ => {}
    }
}

/// Extracts the module name for a DllUnloaded event from session state.
fn get_unloaded_module_name(
    state: &SessionStateUI,
    event: &joybug_core::protocol_io::DebugEvent,
) -> Option<String> {
    if let joybug_core::protocol_io::DebugEvent::DllUnloaded { base_of_dll, .. } = event {
        state.modules.iter().find(|m| m.base == *base_of_dll).map(|m| m.name.clone())
    } else {
        None
    }
}

/// If the "PEB Normalization" setting is enabled, ask joybug-core to restore the
/// configured PEB fields in the target to their non-debugged state. Called on the
/// initial breakpoint: by then ntdll has finished loader/heap initialization, so
/// the values we write (heap flags, etc.) won't be overwritten afterwards.
/// Patching earlier (at ProcessCreated) is too soon — ntdll hasn't set those
/// fields yet and runs after us, clobbering the patch.
fn apply_peb_normalize(
    session: &mut DebugSession,
    pid: u32,
    handle: &AppHandle,
) {
    let cfg = handle
        .state::<crate::settings::SettingsState>()
        .inner()
        .lock()
        .unwrap()
        .peb_normalize
        .clone();
    if !cfg.enabled {
        return;
    }

    let opts = joybug_core::peb_normalize::PebNormalizeOptions {
        being_debugged: cfg.being_debugged,
        heap_flags:     cfg.heap_flags,
    };
    if !opts.any() {
        return;
    }

    let session_id = Some(session.state.lock().unwrap().id.clone());
    match session.normalize_peb(pid, opts) {
        Ok(report) => {
            if !report.applied.is_empty() {
                let msg = format!("Normalized PEB: {}", report.applied.join(", "));
                crate::ui_logger::log_info(handle, &msg, session_id.clone());
                crate::ui_logger::toast_info(handle, &msg);
            }
            for (field, err) in &report.failures {
                let msg = format!("PEB normalization: {} failed: {}", field, err);
                crate::ui_logger::log_warn(handle, &msg, session_id.clone());
                crate::ui_logger::toast_error(handle, &msg);
            }
        }
        Err(e) => {
            let msg = format!("PEB normalization failed: {}", e);
            error!("{}", msg);
            crate::ui_logger::log_warn(handle, &msg, session_id);
            crate::ui_logger::toast_error(handle, &msg);
        }
    }
}

/// Resolve which PID an attach session should target.
///
/// Prefers the stored PID when it's still alive. Otherwise (the target was
/// restarted and got a new PID) it falls back to matching by image name:
/// exactly one match re-attaches automatically; zero or several matches are an
/// error the caller surfaces (for several, the UI offers a picker).
fn resolve_attach_pid(session: &mut DebugSession, stored_pid: u32, target_name: &str) -> Result<u32> {
    let processes = session
        .list_processes()
        .map_err(|e| Error::DebugLoop(format!("Failed to list processes: {}", e)))?;
    super::helpers::match_target_pid(&processes, stored_pid, target_name).map_err(Error::DebugLoop)
}

/// Signal (once) the event handle a Windows JIT launch carried, then forget it.
/// The single place a WER release is reported. Only call it on a JIT session —
/// the lock it takes is on the debug-event hot path. `state` must NOT be locked.
fn release_wer_event(state: &Arc<Mutex<SessionStateUI>>, app_handle: &Option<AppHandle>) {
    let Some(handle) = state.lock().unwrap().jit_event_handle.take() else { return };
    let result = crate::jit::signal_wer_event(handle);
    let Some(app) = app_handle else { return };
    // Only now is the session id worth cloning: this runs once per session.
    let session_id = state.lock().unwrap().id.clone();
    match result {
        Ok(()) => crate::ui_logger::log_info(app, &format!("JIT: signalled WER event handle {handle:#x}"), Some(session_id)),
        Err(e) => {
            let msg = format!("JIT: {e}");
            crate::ui_logger::log_error(app, &msg, Some(session_id));
            crate::ui_logger::toast_error(app, &msg);
        }
    }
}

fn loader_exit_message(event: &joybug_core::protocol_io::DebugEvent) -> Option<String> {
    if let joybug_core::protocol_io::DebugEvent::ProcessExited { pid, exit_code, .. } = event {
        joybug_core::formatting::loader_failure(*exit_code)?;
        return Some(format!(
            "Process {pid} failed during Windows loading: {}",
            joybug_core::formatting::process_exit_status(*exit_code),
        ));
    }
    None
}

pub fn run_debug_session(
    session_state: Arc<Mutex<SessionStateUI>>,
    app_handle: Option<AppHandle>,
) -> Result<()> {
    let (session_id, connector, launch_command, working_directory, environment, attach_pid, jit_launch, sandbox_etw, host_etw) = {
        let state = session_state.lock().unwrap();
        // Sandbox runs debug the guest-path-rewritten command; the effective
        // overlay is set by provisioning and takes precedence when present.
        let (launch_command, working_directory) = match &state.effective_launch_command {
            Some(cmd) => (cmd.clone(), state.effective_working_directory.clone()),
            None => (state.launch_command.clone(), state.working_directory.clone()),
        };
        // Host (non-sandbox) ETW: a session-level `etw` config on a local/remote
        // debug session. The elevated host tracer attaches to the debugged pid.
        let host_etw = if state.sandbox.is_none() && state.linux_guest.is_none() { state.etw.clone() } else { None };
        (
            state.id.clone(),
            crate::commands::SessionConnector::for_state(&state)?,
            launch_command,
            working_directory,
            state.environment.clone(),
            state.attach_pid,
            state.jit_event_handle.is_some(),
            state.sandbox.as_ref().map(|s| s.collect_etw).unwrap_or(false),
            host_etw,
        )
    };
    let managed = matches!(&connector, crate::commands::SessionConnector::Guest(_));

    info!("Starting debug session: {}", session_id);
    // This thread is the session's debug loop for as long as the run lasts.
    crate::telemetry::bind_session(&session_id);

    let ui_receiver = {
        let mut state = session_state.lock().unwrap();
        if managed && state.guest_lifecycle.active_run().is_none() {
            return Ok(());
        }
        let receiver = state.ui_receiver.take().ok_or_else(|| {
            Error::InternalCommunication("UI receiver not available (session already running?)".into())
        })?;
        state.status = SessionStatusUI::Running;
        receiver
    };

    if let Some(ref handle) = app_handle {
        emit_session_event(&session_state, handle);
    }

    let app_handle_clone = app_handle.clone();
    let app_handle_for_exception = app_handle.clone();

    // POSIX signals the exception rules name (Linux targets): the server
    // reports those and delivers every other signal unseen. Sent before the
    // launch, then re-sent from `on_event` whenever the rules change, so an
    // edit in Settings reaches a live session at its next event.
    let initial_signals = app_handle
        .as_ref()
        .map(|handle| super::exceptions::reported_signals(&handle.state::<SettingsState>().inner().lock().unwrap()))
        .unwrap_or_default();
    let mut pushed_signals = initial_signals.clone();

    // ETW: start the tracer once, on the first ProcessCreated. A sandbox session
    // starts the in-guest tracer; a local/remote session with a host ETW config
    // starts the elevated host tracer. Mutually exclusive by construction
    // (`host_etw` is `None` for sandbox sessions), so one flag serves both.
    let tracer_started = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let tracer_session_id = session_id.clone();
    let host_etw_for_closure = host_etw.clone();

    let mut session_builder = connector.primary(&session_state)?
        .on_exception(move |session, _pid, _tid, code, _address, first_chance, _parameters| {
            // Read and clear pass_exception_on_continue flag from state
            let pass = {
                let mut state = session.state.lock().unwrap();
                let flag = state.pass_exception_on_continue;
                state.pass_exception_on_continue = false;
                flag
            };

            if pass {
                return Ok(joybug_core::protocol_io::ExceptionAction::PassToApplication);
            }

            // Check per-code exception rules from settings. Only "pass" changes
            // the continue status; "stop" and "handled" both mean handled here
            // (on_event decides whether to pause via `exception_should_stop`).
            if let Some(ref handle) = app_handle_for_exception {
                let settings = handle.state::<SettingsState>().inner().lock().unwrap().clone();
                return Ok(match super::exceptions::exception_rule_action(&settings, code, first_chance) {
                    "pass" => joybug_core::protocol_io::ExceptionAction::PassToApplication,
                    _ => joybug_core::protocol_io::ExceptionAction::HandledByDebugger,
                });
            }

            // Default: handled by debugger (on_event controls whether we pause)
            Ok(joybug_core::protocol_io::ExceptionAction::HandledByDebugger)
        })
        .on_event(move |session, event| {
            // Stop is published before terminating the target/VM. Ignore the
            // resulting exit/connection unwind instead of reporting a failure.
            if matches!(session.state.lock().unwrap().status, SessionStatusUI::Stopped) {
                return Ok(false);
            }
            if let joybug_core::protocol_io::DebugEvent::ProcessDetached { pid, reason, .. } = event {
                // This is confirmation from the tracer, not a new debug stop.
                // No inspection, finalization or Continue may target this PID.
                let gate = module_breakpoints::gate(&session.state);
                let _guard = gate.lock().unwrap();
                let id = {
                    let mut state = session.state.lock().unwrap();
                    state.guest_lifecycle.acknowledge_detach();
                    state.breakpoint_modules.clear();
                    state.status = SessionStatusUI::Stopped;
                    state.id.clone()
                };
                if let Some(handle) = app_handle_clone.as_ref() {
                    let message = format!("Automatically detached from PID {pid}: {reason}");
                    crate::ui_logger::log_info(handle, &message, Some(id));
                    crate::ui_logger::toast_info(handle, &message);
                }
                return Ok(false);
            }
            debug!("📥 Received debug event from server: {}", event);
            info!("Debug event: {}", event);
            // From here to the wait for the user's next command is what a
            // pause costs before the UI can react to it.
            crate::telemetry::target_stopped();
            let event_kind = if crate::telemetry::enabled() { crate::telemetry::variant_name(event) } else { "" };
            let event_scope = crate::telemetry::request_scope(event_kind);
            let mut event_span = crate::telemetry::span("app.debug_event");

            // A new event means the target ran: whatever stack walk and
            // exception record the previous pause produced are stale.
            {
                let mut state = session.state.lock().unwrap();
                state.callstack_cache.clear();
                state.exception_detail = None;
            }

            if let Some(ref handle) = app_handle_clone {
                let wanted = super::exceptions::reported_signals(&handle.state::<SettingsState>().inner().lock().unwrap());
                if wanted != pushed_signals {
                    if let Err(e) = session.set_reported_signals(&wanted) {
                        info!("Signal policy not applied: {}", e);
                    }
                    pushed_signals = wanted;
                }
            }

            // JIT launch: release WER at the attach break (or whatever first
            // pauses), not at ProcessCreated. Signalling earlier lets the
            // crashed thread re-raise while the break-in thread is still
            // parked in DbgBreakPoint, and its exit would then queue behind
            // the crash. The list is the attach's synthetic replay, Output
            // included (an OutputDebugString during it is not a pause); stated
            // negatively on purpose, so an event we do not know about still
            // discharges the obligation rather than stranding WER. The
            // `jit_launch` guard keeps every non-JIT session off the lock.
            if jit_launch
                && !matches!(
                    event,
                    joybug_core::protocol_io::DebugEvent::ProcessCreated { .. }
                        | joybug_core::protocol_io::DebugEvent::ThreadCreated { .. }
                        | joybug_core::protocol_io::DebugEvent::DllLoaded { .. }
                        | joybug_core::protocol_io::DebugEvent::Output { .. }
                )
            {
                release_wer_event(&session.state, &app_handle_clone);
            }

            // ETW: attach the tracer to the process tree on the first
            // ProcessCreated (fires once). The target is held at the loader
            // breakpoint here, so little runs before the tracer arms. Sandbox
            // sessions start the in-guest tracer; host ETW ensures the elevated
            // resident tracer is attached — on the session's first ever run that
            // launches it (one UAC), on a later restart it re-targets the
            // already-running tracer (no UAC) via the app-global registry, which
            // outlives this per-run closure.
            if (sandbox_etw || host_etw_for_closure.is_some())
                && matches!(event, joybug_core::protocol_io::DebugEvent::ProcessCreated { .. })
                && !tracer_started.swap(true, std::sync::atomic::Ordering::SeqCst)
            {
                if let Some(h) = app_handle_clone.as_ref() {
                    let pid = event.pid();
                    if sandbox_etw {
                        let handles = h.state::<crate::state::SandboxHandlesMap>();
                        let guard = handles.lock().unwrap();
                        if let Some(sb) = guard.get(&tracer_session_id) {
                            crate::sandbox::start_tracer(sb, pid);
                            info!("started sandbox ETW tracer for pid {}", pid);
                        }
                    } else if let Some(ref etw) = host_etw_for_closure {
                        let tracers = h.state::<crate::state::HostTracersMap>();
                        if let Err(e) = crate::etw::ensure_host_tracer(&tracers, &tracer_session_id, pid, etw) {
                            warn!("failed to start host ETW tracer: {e}");
                            crate::ui_logger::toast_error(h, &format!("ETW tracer failed to start: {e}"));
                        } else {
                            info!("host ETW tracer attached to pid {}", pid);
                        }
                    }
                }
            }

            let handle = match app_handle_clone.as_ref() {
                Some(h) => h,
                None => {
                    // No app handle available — just continue the debug loop without UI updates
                    return Ok(true);
                }
            };
            // Exceptions get a decoded record (code name, symbolized fault and
            // referenced addresses, read/write, callstack) instead of the raw
            // tuple; the stack walk it performs primes the per-pause cache the
            // Stack panel reads from, so nothing is queried twice. Captured for
            // every exception, pausing or not — `capture_exception_context`
            // (see `settings.rs`) is the opt-out for exception storms.
            let mut exception_detail = match event {
                joybug_core::protocol_io::DebugEvent::Exception { .. } => {
                    let capture = handle.state::<SettingsState>().inner().lock().unwrap().capture_exception_context;
                    let _span = crate::telemetry::span("app.describe_exception");
                    super::exceptions::describe_exception(session, event, capture)
                }
                _ => None,
            };
            // A loader status can arrive as an exception before ProcessExited.
            // Decode the observed status without treating a first-chance
            // exception as a terminal failure or changing exception policy.
            if let Some(detail) = exception_detail.as_mut().filter(|_| !managed) {
                if let Some(description) = joybug_core::formatting::loader_failure(detail.code) {
                    detail.message.push_str(" — ");
                    detail.message.push_str(description);
                }
            }
            let session_id = session.state.lock().unwrap().id.clone();
            let loader_exit = if managed { None } else { loader_exit_message(event) };
            if let joybug_core::protocol_io::DebugEvent::ProcessExited { pid, exit_code, .. } = event {
                if let Some(message) = &loader_exit {
                    crate::ui_logger::log_error(handle, message, Some(session_id));
                    crate::ui_logger::toast_error(handle, message);
                } else {
                    let message = if managed {
                        format!("Process {pid} exited with code {exit_code}")
                    } else {
                        format!("Process {pid} exited with code {}", joybug_core::formatting::process_exit_status(*exit_code))
                    };
                    crate::ui_logger::log_info(handle, &message, Some(session_id));
                    crate::ui_logger::toast_info(handle, &message);
                }
            } else {
                match &exception_detail {
                    Some(detail) => crate::ui_logger::log_exception(handle, detail, Some(session_id)),
                    None => crate::ui_logger::log_debug(
                        handle,
                        &format!("Received debug event: {}", event),
                        Some(session_id),
                    ),
                }
            }
            // Toast remaining events here; output, DLL and process-exit events
            // have richer notices of their own. The frontend coalesces any
            // bursts (e.g. thousands of thread-creates) into a single summary toast.
            if !matches!(
                event,
                joybug_core::protocol_io::DebugEvent::Output { .. }
                    | joybug_core::protocol_io::DebugEvent::DllLoaded { .. }
                    | joybug_core::protocol_io::DebugEvent::DllUnloaded { .. }
                    | joybug_core::protocol_io::DebugEvent::ProcessCreated { .. }
                    | joybug_core::protocol_io::DebugEvent::ProcessExited { .. }
            ) {
                // For breakpoint hits, name the group + module (entry/TLS) or the user's
                // label instead of the raw "Breakpoint(pid=…, address=0x…)" tuple.
                let msg = match event {
                    joybug_core::protocol_io::DebugEvent::Breakpoint { address, .. }
                    | joybug_core::protocol_io::DebugEvent::SingleShotBreakpoint { address, .. }
                    | joybug_core::protocol_io::DebugEvent::HardwareBreakpoint { address, .. } => {
                        super::breakpoints::breakpoint_hit_message(session, *address)
                            .unwrap_or_else(|| format!("{}", event))
                    }
                    _ => match &exception_detail {
                        Some(detail) => detail.message.clone(),
                        None => format!("{}", event),
                    },
                };
                if !managed && exception_detail.as_ref().is_some_and(|detail| {
                    joybug_core::formatting::loader_failure(detail.code).is_some()
                }) {
                    crate::ui_logger::toast_error(handle, &msg);
                } else {
                    crate::ui_logger::toast_info(handle, &msg);
                }
            }
            // Moved in only now that the log entry and the toast have read it.
            session.state.lock().unwrap().exception_detail = exception_detail;

            // A single-shot breakpoint is auto-removed server-side on its one hit; drop
            // its UI row too so the list stays in sync (whether we pause or continue).
            if let joybug_core::protocol_io::DebugEvent::SingleShotBreakpoint { address, .. } = event {
                let gate = module_breakpoints::gate(&session.state);
                let _guard = gate.lock().unwrap();
                if super::breakpoints::remove_single_shot_row_on_hit(session, *address) {
                    emit_breakpoints_event(session, &app_handle_clone);
                }
            }

            // Drive an in-progress source-line step: keep single-stepping without
            // pausing the UI until the PC leaves the starting source line. When it
            // returns Some(true) the next step is already armed, so we resume; the
            // final step falls through to the normal pause path below.
            if let joybug_core::protocol_io::DebugEvent::StepComplete { pid, tid, address, .. } = event {
                if let Some(keep_going) = super::dispatch::advance_source_line_step(session, *pid, *tid, *address) {
                    if keep_going {
                        return Ok(true);
                    }
                }
            }

            // Record the target's architecture as soon as it exists: launch,
            // attach and JIT all announce the process with ProcessCreated. A
            // WOW64 target reports X86 here, which every pointer-width and
            // disassembly decision downstream keys on.
            if matches!(event, joybug_core::protocol_io::DebugEvent::ProcessCreated { .. }) {
                match session.get_process_architecture(event.pid()) {
                    Ok(arch) => session.state.lock().unwrap().arch = Some(arch),
                    Err(e) => warn!("Failed to query process architecture: {}", e),
                }
            }

            // Apply "PEB Normalization" at the initial breakpoint, before the target's
            // main() runs. This happens regardless of whether the initial breakpoint
            // is configured to pause, so the target always sees non-debugged values.
            if !managed && matches!(event, joybug_core::protocol_io::DebugEvent::InitialBreakpoint { .. }) {
                apply_peb_normalize(session, event.pid(), handle);
            }

            // Special handling for OutputDebugString
            if let joybug_core::protocol_io::DebugEvent::Output { output, .. } = event {
                let session_id = {
                    let state = session.state.lock().unwrap();
                    state.id.clone()
                };
                let output = format!("OutputDebugString: {}", output);
                crate::ui_logger::log_info(handle, &output, Some(session_id));
                // The frontend dispatcher coalesces bursts of these into a summary toast.
                crate::ui_logger::toast_info(handle, &output);

                {
                    let mut state = session.state.lock().unwrap();
                    state.events.push(event.clone());
                }
                emit_session_event(&session.state, handle);

                let stop = handle.state::<SettingsState>().inner().lock().unwrap().stop_on_debug_output;
                if !stop {
                    return Ok(true);
                }
                // Fall through to pause path
            }

            // ThreadExited: respect settings whether to pause or not
            if let joybug_core::protocol_io::DebugEvent::ThreadExited { .. } = event {
                let should_pause_on_thread_exit = {
                    let s = handle.state::<SettingsState>();
                    let s = s.lock().unwrap();
                    s.stop_on_thread_exit
                };
                if !should_pause_on_thread_exit {
                    {
                        let mut state = session.state.lock().unwrap();
                        state.current_event = Some(event.clone());
                        state.events.push(event.clone());
                        update_session_from_event(&mut state, event);
                    }
                    emit_session_event(&session.state, handle);
                    return Ok(true);
                }
            }

            // Run loader work before deciding whether this event should pause.
            let module_event = {
                let _span = crate::telemetry::span("app.event_breakpoints");
                handle_event_breakpoints(session, &app_handle_clone, event)
            };
            let pass = module_event.as_ref().map(|work| &work.pass);
            let deferred_pause = pass.and_then(|pass| pass.unresolved_enabled_name.as_deref());
            if matches!(event, joybug_core::protocol_io::DebugEvent::ProcessCreated { .. }) && deferred_pause.is_none() {
                crate::ui_logger::toast_info(handle, &event.to_string());
            }
            let bp_gate = module_breakpoints::gate(&session.state);
            {
                let settings = handle.state::<SettingsState>().inner().lock().unwrap().clone();
                let should_pause = match event {
                    joybug_core::protocol_io::DebugEvent::ProcessCreated { .. } => settings.stop_on_process_create,
                    joybug_core::protocol_io::DebugEvent::ProcessExited { .. } => settings.stop_on_process_exit,
                    joybug_core::protocol_io::DebugEvent::ThreadCreated { .. } => settings.stop_on_thread_create,
                    joybug_core::protocol_io::DebugEvent::ThreadExited { .. } => settings.stop_on_thread_exit,
                    joybug_core::protocol_io::DebugEvent::DllLoaded { .. } => settings.stop_on_dll_load,
                    joybug_core::protocol_io::DebugEvent::DllUnloaded { .. } => settings.stop_on_dll_unload,
                    // A JIT (AeDebug) attach always runs through the attach
                    // break: the crash itself is re-raised as a second-chance
                    // exception on the faulting thread only after WER's event
                    // is signalled and the debugger continues — the same reason
                    // WinDbg registers itself with `-g`.
                    joybug_core::protocol_io::DebugEvent::InitialBreakpoint { .. } => settings.stop_on_initial_breakpoint && !jit_launch,
                    // A single-step exception (0x80000004) reaching the client is
                    // always program-raised: debugger-initiated steps surface as
                    // StepComplete and internal re-arms are consumed server-side. So
                    // it flows through the normal per-code exception-rule path below
                    // (default: pause), letting the user choose Go (Pass Exception).
                    joybug_core::protocol_io::DebugEvent::Exception { code, first_chance, .. } => {
                        super::exceptions::exception_should_stop(&settings, *code, *first_chance)
                    }
                    joybug_core::protocol_io::DebugEvent::Unknown { .. } => false,
                    _ => true,
                };

                let is_process_exit = matches!(event, joybug_core::protocol_io::DebugEvent::ProcessExited { .. });

                if is_process_exit {
                    let _guard = bp_gate.lock().unwrap();
                    session.state.lock().unwrap().breakpoint_modules.clear();
                }
                let unloaded_module_name = module_event.as_ref().and_then(|work| work.unloaded.clone());
                if !should_pause && deferred_pause.is_none() {
                    // A non-pausing ProcessExited ends the run rather than
                    // auto-continuing: record the event, tear the live state
                    // down, and let the debug loop unwind.
                    if is_process_exit {
                        let _guard = bp_gate.lock().unwrap();
                        {
                            let mut state = session.state.lock().unwrap();
                            let stopped = matches!(state.status, SessionStatusUI::Stopped);
                            state.current_event = Some(event.clone());
                            state.events.push(event.clone());
                            super::helpers::finalize_process_exit(&mut state);
                            if !stopped {
                                if let Some(message) = &loader_exit {
                                    state.status = SessionStatusUI::Error(message.clone());
                                }
                            }
                        }
                        emit_breakpoints_event(session, &app_handle_clone);
                        emit_session_event(&session.state, handle);
                        return Ok(true);
                    }

                    let guard = bp_gate.lock().unwrap();
                    {
                        let mut state = session.state.lock().unwrap();
                        if matches!(state.status, SessionStatusUI::Stopped) {
                            return Ok(false);
                        }
                        state.current_event = Some(event.clone());
                        state.events.push(event.clone());
                        if module_event.is_none() {
                            update_session_from_event(&mut state, event);
                        }
                        state.status = SessionStatusUI::Running;
                    }

                    if pass.is_some_and(|pass| pass.changed) {
                        emit_breakpoints_event(session, &app_handle_clone);
                    }

                    let session_id = session.state.lock().unwrap().id.clone();
                    emit_dll_events(handle, &session_id, event, unloaded_module_name, false);

                    // Skip full session-updated event for DLL events during auto-continue.
                    // The frontend already receives dll-loaded/dll-unloaded events directly
                    // and doesn't need a full session state update while running.
                    let is_dll_event = matches!(
                        event,
                        joybug_core::protocol_io::DebugEvent::DllLoaded { .. }
                            | joybug_core::protocol_io::DebugEvent::DllUnloaded { .. }
                    );
                    if !is_dll_event {
                        emit_session_event(&session.state, handle);
                    }
                    drop(guard);
                    if let Some(work) = &module_event {
                        work.start_symbol_work(session, handle);
                    }
                    return Ok(true);
                }

                // Update session state from event (pausing path).
                //
                // A pause on ProcessExited is a real break, not a cosmetic one:
                // the debuggee is a zombie whose handles (process, threads,
                // address space) stay valid until the debugger issues the final
                // ContinueDebugEvent, so registers, memory, modules and the
                // callstack all still resolve — the exiting thread's RIP sits in
                // the exit path. The session is torn down for real when the user
                // resumes and the debug loop unwinds.
                let context = match session.get_thread_context(event.pid(), event.tid()) {
                    Ok(ctx) => Some(ctx),
                    // On a process-exit break the registers are a bonus, not the
                    // point — surface the exit as a normal pause even if the OS
                    // refuses the context, instead of failing the whole session.
                    Err(e) if is_process_exit => {
                        error!("Failed to get thread context on process exit: {}", e);
                        None
                    }
                    Err(e) => {
                        error!("Failed to get thread context: {}", e);
                        session.state.lock().unwrap().status = SessionStatusUI::Error(format!("GetThreadContext failed: {}", e));
                        emit_session_event(&session.state, handle);
                        return Ok(false);
                    }
                };

                let _guard = bp_gate.lock().unwrap();
                {
                    let mut state = session.state.lock().unwrap();
                    if matches!(state.status, SessionStatusUI::Stopped) {
                        return Ok(false);
                    }
                    state.current_event = Some(event.clone());
                    state.events.push(event.clone());
                    state.status = SessionStatusUI::Paused;
                    state.current_context = context.map(crate::events::convert_raw_context_to_serializable);
                    state.selected_tid = None;

                    if module_event.is_none() {
                        update_session_from_event(&mut state, event);
                    }
                }
                if !managed { module_breakpoints::apply_ready_auto(session, &app_handle_clone, event.pid()); }

                let session_id = session.state.lock().unwrap().id.clone();
                emit_dll_events(handle, &session_id, event, unloaded_module_name, deferred_pause.is_some());
                if let Some(message) = deferred_pause {
                    crate::ui_logger::log_info(handle, message, Some(session_id));
                    crate::ui_logger::toast_info(handle, message);
                }

                emit_session_event(&session.state, handle);
                emit_breakpoints_event(session, &app_handle_clone);
            }
            if let Some(work) = &module_event {
                work.start_symbol_work(session, handle);
            }

            {
                let _span = crate::telemetry::span("app.emit.pause_lists");
                emit_patches_event(session, &app_handle_clone, false);
                super::bookmarks::emit_bookmarks_event(session, event.pid(), &app_handle_clone);
            }

            info!("Debug event received, waiting for user command");
            event_span.attr("paused", 1);
            drop(event_span);
            drop(event_scope);

            // Wait for user commands
            match handle_ui_commands(&ui_receiver, session, &app_handle_clone, event) {
                Ok(should_continue) => {
                    if let Some(message) = loader_exit {
                        {
                            let mut state = session.state.lock().unwrap();
                            if !matches!(state.status, SessionStatusUI::Stopped | SessionStatusUI::Error(_)) {
                                state.status = SessionStatusUI::Error(message);
                            }
                        }
                        emit_session_event(&session.state, handle);
                    }
                    return Ok(should_continue);
                }
                Err(e) => {
                    error!("Error handling UI commands: {}", e);
                    let mut state = session.state.lock().unwrap();
                    state.status = SessionStatusUI::Error(e.to_string());
                    return Ok(false);
                }
            }
        });

    // Suppress auto-download for modules whose symbol download failed in a
    // previous run: a restart must never re-try them on its own — only an
    // explicit user retry does (which also clears the persisted entry).
    if !managed {
        let denied = crate::symbol_store::load_failed_symbols(&launch_command);
        if !denied.is_empty() {
            if let Err(e) = session_builder.set_symbol_deny_list(denied) {
                // Older external servers don't know the request — degrade quietly.
                info!("Symbol deny list not applied (server too old?): {}", e);
            }
        }
    }

    if !initial_signals.is_empty() {
        if let Err(e) = session_builder.set_reported_signals(&initial_signals) {
            info!("Signal policy not applied (server too old?): {}", e);
        }
    }

    // The diagnostic disassembly switches, when any is on. Later changes are
    // pushed by `update_debug_settings`.
    let disasm_options = super::disassembly::disasm_options(&app_handle);
    if disasm_options != Default::default() {
        if let Err(e) = session_builder.set_disasm_options(disasm_options) {
            info!("Disassembly options not applied: {}", e);
        }
    }

    // Attach to an existing process, or launch the configured command.
    if managed && session_state.lock().unwrap().guest_lifecycle.active_run().is_none() {
        return Ok(());
    }
    let _final_state = match attach_pid {
        Some(stored_pid) => {
            // The stored PID may be stale (target restarted → new PID). Resolve
            // it: keep it if still alive, else fall back to a unique match by the
            // target's image name so a restarted single instance re-attaches
            // automatically.
            let pid = resolve_attach_pid(&mut session_builder, stored_pid, &launch_command)?;
            if pid != stored_pid {
                info!("Stored attach pid {} not found; re-attaching to pid {} ({})", stored_pid, pid, launch_command);
                session_state.lock().unwrap().attach_pid = Some(pid);
            }
            info!("Attaching debug session {} to pid {}", session_id, pid);
            let result = session_builder.attach(pid);
            // A JIT attach that failed before producing any event must still
            // release WER, or the crashed process hangs forever behind us.
            release_wer_event(&session_state, &app_handle);
            result.map_err(|e| Error::DebugLoop(e.to_string()))?
        }
        None => session_builder
            .launch_with_options(launch_command, working_directory, environment)
            .map_err(|e| Error::DebugLoop(e.to_string()))?,
    };

    // Mark session as finished
    let gate = module_breakpoints::gate(&session_state);
    let _guard = gate.lock().unwrap();
    {
        let mut state = session_state.lock().unwrap();
        if !matches!(state.status, SessionStatusUI::Error(_)) {
            state.status = SessionStatusUI::Stopped;
        }
        // A retained terminal error still has no live process resources.
        state.reset();
    }

    // Emit final session update, then the persisted-config lists: `reset()` just
    // deactivated every breakpoint/patch and dropped bookmark freezes, and the
    // frontend only learns about that through these events (a stop from Running
    // never re-seeds from the session payload).
    if let Some(ref handle) = app_handle {
        emit_session_event(&session_state, handle);
        super::breakpoints::emit_breakpoints_event_from_state(&session_state, handle);
        super::patches::emit_patches_event_from_state(&session_state, handle, true);
        super::bookmarks::emit_bookmarks_event_from_state(&session_state, handle);
    }

    info!("Debug session {} finished", session_id);
    Ok(())
}

// Helper function to emit session-updated events
pub(crate) fn emit_session_event(
    session_state: &Arc<Mutex<SessionStateUI>>,
    app_handle: &AppHandle,
) {
    let _span = crate::telemetry::span("app.emit.session_updated");
    let debug_session = {
        let state = session_state.lock().unwrap();
        if state.guest_lifecycle.deleted() { return; }
        state.to_debug_session()
    };

    if let Err(e) = app_handle.emit("session-updated", &debug_session) {
        error!("Failed to emit session-updated event for {}: {}", debug_session.id, e);
    }
}
