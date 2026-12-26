use crate::error::{Error, Result};
use crate::session::{run_debug_session, emit_session_event, LocalServer, UICommand};
use crate::state::{
    DebugSessionUI, EmbeddedServersMap, SandboxHandlesMap, SandboxSettings, SessionInit,
    LinuxGuest, SessionStateUI, SessionStatesMap, SessionStatusUI,
};
use joybug_core::protocol::{DebuggerRequest, MinidumpKind};
use std::sync::{Arc, Mutex};
use std::thread;
use tauri::{State, Emitter, Manager};
use tracing::{error, info, warn};

#[tauri::command]
pub fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

/// Default working directory for a launch: the directory containing the target
/// executable. Returns None when the executable path is relative or its parent
/// doesn't exist (the debuggee then inherits the debugger's cwd).
fn default_working_directory(launch_command: &str) -> Option<String> {
    let cmd = launch_command.trim();
    let exe: String = if let Some(rest) = cmd.strip_prefix('"') {
        rest.split('"').next().unwrap_or("").to_string()
    } else {
        // Unquoted: resolve like CreateProcessW — the longest space-delimited
        // prefix naming an existing file, falling back to the first token.
        let mut candidate: Option<&str> = None;
        for idx in cmd
            .match_indices(' ')
            .map(|(i, _)| i)
            .chain(std::iter::once(cmd.len()))
        {
            let prefix = &cmd[..idx];
            if std::path::Path::new(prefix).is_file() {
                candidate = Some(prefix);
            }
        }
        candidate
            .or_else(|| cmd.split_whitespace().next())
            .unwrap_or("")
            .to_string()
    };
    let path = std::path::Path::new(&exe);
    if !path.is_absolute() {
        return None;
    }
    path.parent()
        .filter(|p| p.is_dir())
        .map(|p| p.to_string_lossy().into_owned())
}

/// An empty environment list means "inherit" — store it as `None` so the
/// frontend and the launch path only ever see one representation.
fn normalize_environment(environment: Option<Vec<(String, String)>>) -> Option<Vec<(String, String)>> {
    environment.filter(|vars| !vars.is_empty())
}

/// Normalize the working directory coming from the UI: blank means "not set",
/// which for local launches defaults to the executable's directory.
fn effective_working_directory(
    working_directory: Option<String>,
    launch_command: &str,
    is_local_run: bool,
    attach_pid: Option<u32>,
) -> Option<String> {
    working_directory
        .filter(|w| !w.trim().is_empty())
        .or_else(|| {
            if is_local_run && attach_pid.is_none() {
                default_working_directory(launch_command)
            } else {
                None
            }
        })
}

#[allow(clippy::too_many_arguments)]
fn validate_guest_mode(
    guest: Option<&LinuxGuest>, command: &str, local: bool, url: &str,
    attach: Option<u32>, non_invasive: bool, jit: Option<u64>, sandbox: bool, etw: bool,
) -> std::result::Result<(), String> {
    let Some(selector) = guest else { return Ok(()) };
    selector.validate()?;
    if local || !url.is_empty() || attach.is_some() || non_invasive || jit.is_some() || sandbox || etw {
        return Err("Managed Linux guests support launch only, without a server URL, Sandbox, JIT or ETW".into());
    }
    if command.trim().is_empty() {
        return Err("Enter a command to launch in the guest".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn create_debug_session(
    name: String,
    server_url: String,
    launch_command: String,
    working_directory: Option<String>,
    environment: Option<Vec<(String, String)>>,
    is_local_run: bool,
    attach_pid: Option<u32>,
    non_invasive: Option<bool>,
    jit_event_handle: Option<u64>,
    sandbox: Option<SandboxSettings>,
    etw: Option<crate::state::EtwConfig>,
    linux_guest: Option<LinuxGuest>,
    session_states: State<'_, SessionStatesMap>,
    app_handle: tauri::AppHandle,
) -> std::result::Result<String, String> {
    let non_invasive = non_invasive.unwrap_or(false);
    validate_guest_mode(linux_guest.as_ref(), &launch_command, is_local_run, &server_url,
        attach_pid, non_invasive, jit_event_handle, sandbox.is_some(), etw.is_some())?;

    // The working-directory default stats the launch-command path, which can
    // block for seconds on slow media (UNC share, unplugged drive) — resolve
    // it on the blocking pool before touching any state.
    let working_directory = {
        let launch_command = launch_command.clone();
        super::run_blocking(move || {
            Ok(effective_working_directory(working_directory, &launch_command, is_local_run, attach_pid))
        })
        .await
        .map_err(|e| e.to_string())?
    };

    let mut states = session_states.lock().unwrap();

    // Sandbox sessions all carry an empty server_url (the guest address is only
    // known after provisioning), so they can't be de-duplicated by URL here —
    // skip the check for them (and for local/attach sessions, as before).
    if !is_local_run && attach_pid.is_none() && sandbox.is_none() && linux_guest.is_none() {
        for session_state in states.values() {
            let state = session_state.lock().unwrap();
            if state.sandbox.is_none() && state.linux_guest.is_none() && !state.is_local_run && state.server_url == server_url && state.launch_command == launch_command {
                return Err(Error::SessionAlreadyExists.to_string());
            }
        }
    }

    let session_id = format!("session_{}", uuid::Uuid::new_v4());

    // Local and sandbox sessions have no user-supplied server_url; sandbox
    // provisioning fills it in at start with the guest address.
    let effective_server_url = if is_local_run || sandbox.is_some() {
        String::new()
    } else {
        server_url
    };

    let session_state_arc = Arc::new(Mutex::new(SessionStateUI::new(SessionInit {
        id: session_id.clone(),
        name,
        server_url: effective_server_url,
        launch_command,
        working_directory,
        environment: normalize_environment(environment),
        is_local_run,
        attach_pid,
        non_invasive,
        jit_event_handle,
        sandbox,
        etw,
        linux_guest,
    })));

    session_state_arc.lock().unwrap().reload_target_stores();

    states.insert(session_id.clone(), session_state_arc.clone());

    drop(states);

    crate::ui_logger::log_info(
        &app_handle,
        &format!("Debug session created: {}", session_id),
        Some(session_id.clone()),
    );

    emit_session_event(&session_state_arc, &app_handle);

    info!("Created debug session: {}", session_id);
    Ok(session_id)
}

/// An edit into a managed guest has to retire a *different* transport. Reserve
/// the stopped desktop definition before releasing its resources: restart
/// workers, the old loop and ordinary desktop commands may still be unwinding.
async fn retire_desktop_for_guest(
    session: Arc<Mutex<SessionStateUI>>, app: tauri::AppHandle,
) -> std::result::Result<Option<Arc<()>>, String> {
    super::run_blocking(move || {
        let (id, ticket) = {
            let mut state = session.lock().unwrap();
            if state.linux_guest.is_some() { return Ok(None); }
            if !matches!(state.status, SessionStatusUI::Stopped | SessionStatusUI::Error(_)) {
                return Err(Error::InvalidSessionState("Wait for the desktop debug loop to finish before converting the session".into()));
            }
            if state.jit_event_handle.is_some() {
                return Err(Error::InvalidSessionState("A pending JIT attach cannot be converted to a managed launch".into()));
            }
            let ticket = state.guest_lifecycle.begin_conversion()?;
            (state.id.clone(), ticket)
        };
        retire_desktop_resources(&id, &app.state::<super::OobPool>(), &app.state::<EmbeddedServersMap>(),
            &app.state::<SandboxHandlesMap>(), &app.state::<crate::state::HostTracersMap>());
        Ok(Some(ticket))
    }).await.map_err(|e| e.to_string())
}

fn retire_desktop_resources(
    id: &str, oob: &super::OobPool, servers: &EmbeddedServersMap,
    sandboxes: &SandboxHandlesMap, tracers: &crate::state::HostTracersMap,
) {
    oob.remove(id);
    let server = servers.lock().unwrap().remove(id);
    let sandbox = sandboxes.lock().unwrap().remove(id);
    drop((server, sandbox));
    crate::etw::stop_host_tracer(tracers, id);
    super::etw_trace::evict_cursors(id);
}

/// The owner moves from provisioning to the debug loop or run-only watcher.
/// Restart waits for its last state write, not independent jobs on the old run.
#[derive(Default)]
pub(crate) struct DesktopExit {
    done: Mutex<bool>,
    wake: std::sync::Condvar,
}

pub(crate) struct DesktopOwner {
    exit: Arc<DesktopExit>,
    _mode: Arc<()>,
}

impl Drop for DesktopOwner {
    fn drop(&mut self) {
        *self.exit.done.lock().unwrap() = true;
        self.exit.wake.notify_all();
    }
}

fn claim_primary(state: &mut SessionStateUI) -> Result<DesktopOwner> {
    if state.linux_guest.is_some() || state.desktop_exit.as_ref().is_some_and(|exit| !*exit.done.lock().unwrap()) {
        return Err(Error::InvalidSessionState("Previous session run is still active".into()));
    }
    let owner = DesktopOwner { exit: Arc::default(), _mode: state.guest_lifecycle.desktop_use()? };
    state.desktop_exit = Some(owner.exit.clone());
    Ok(owner)
}

fn desktop_work(session: &Arc<Mutex<SessionStateUI>>) -> Result<Arc<()>> {
    let mut state = session.lock().unwrap();
    if state.linux_guest.is_some() {
        return Err(Error::InvalidSessionState("Session mode changed before the desktop operation started".into()));
    }
    state.guest_lifecycle.desktop_use()
}

#[tauri::command]
pub async fn update_debug_session(
    session_id: String,
    name: String,
    server_url: String,
    launch_command: String,
    working_directory: Option<String>,
    environment: Option<Vec<(String, String)>>,
    is_local_run: bool,
    attach_pid: Option<u32>,
    non_invasive: Option<bool>,
    sandbox: Option<SandboxSettings>,
    etw: Option<crate::state::EtwConfig>,
    linux_guest: Option<LinuxGuest>,
    session_states: State<'_, SessionStatesMap>,
    app_handle: tauri::AppHandle,
) -> std::result::Result<(), String> {
    let non_invasive = non_invasive.unwrap_or(false);
    validate_guest_mode(linux_guest.as_ref(), &launch_command, is_local_run, &server_url,
        attach_pid, non_invasive, None, sandbox.is_some(), etw.is_some())?;

    // See create_debug_session: the default-cwd stats must stay off the
    // async runtime workers and the main thread.
    let working_directory = {
        let launch_command = launch_command.clone();
        super::run_blocking(move || {
            Ok(effective_working_directory(working_directory, &launch_command, is_local_run, attach_pid))
        })
        .await
        .map_err(|e| e.to_string())?
    };

    let original = super::get_session_arc(&session_id, &session_states).map_err(|e| e.to_string())?;
    let conversion = if linux_guest.is_some() {
        retire_desktop_for_guest(original.clone(), app_handle.clone()).await?
    } else { None };

    let states = session_states.lock().unwrap();

    if !is_local_run && attach_pid.is_none() && sandbox.is_none() && linux_guest.is_none() {
        for (id, session_state) in states.iter() {
            if id != &session_id {
                let state = session_state.lock().unwrap();
                if state.sandbox.is_none() && state.linux_guest.is_none() && !state.is_local_run && state.server_url == server_url && state.launch_command == launch_command {
                    return Err(Error::SessionAlreadyExists.to_string());
                }
            }
        }
    }

    if let Some(session_state) = states.get(&session_id) {
        let mut state = session_state.lock().unwrap();
        if !Arc::ptr_eq(session_state, &original) || !state.guest_lifecycle.owns_conversion(conversion.as_ref())
            || (linux_guest.is_some() && state.linux_guest.is_none() && conversion.is_none())
        {
            return Err("Session changed while preparing the edit".into());
        }

        if state.guest_lifecycle.busy() || state.guest_lifecycle.deleted() {
            return Err("Wait for the managed guest session to finish before editing it".into());
        }
        if linux_guest.is_some() && state.jit_event_handle.is_some() {
            return Err("A pending JIT attach cannot be converted to a managed launch".into());
        }
        if !matches!(state.status, SessionStatusUI::Stopped | SessionStatusUI::Error(_)) {
            return Err("Session can only be edited when in 'Stopped' or 'Error' state.".to_string());
        }

        state.name = name;
        state.guest_lifecycle.cancel_pending_start();
        let previous_key = state.target_store_key().into_owned();
        state.is_local_run = is_local_run;
        state.server_url = if is_local_run || sandbox.is_some() { String::new() } else { server_url };
        state.working_directory = working_directory;
        state.environment = normalize_environment(environment);
        state.launch_command = launch_command;
        state.attach_pid = attach_pid;
        state.non_invasive = non_invasive;
        state.sandbox = sandbox;
        state.etw = etw;

        let session_state_arc = session_state.clone();
        state.linux_guest = linux_guest;
        if state.target_store_key() != previous_key {
            state.reload_target_stores();
        }

        drop(conversion);
        drop(state);
        drop(states);

        crate::ui_logger::log_info(
            &app_handle,
            &format!("Debug session updated: {}", session_id),
            Some(session_id.clone()),
        );

        emit_session_event(&session_state_arc, &app_handle);

        info!("Updated debug session: {}", session_id);
        Ok(())
    } else {
        Err(Error::SessionNotFound(session_id).to_string())
    }
}

#[tauri::command]
pub fn get_debug_sessions(
    session_states: State<'_, SessionStatesMap>,
) -> Result<Vec<DebugSessionUI>> {
    let states = session_states.lock().unwrap();

    let sessions: Vec<DebugSessionUI> = states
        .values()
        .map(|session_state| {
            let mut state = session_state.lock().unwrap();
            state.to_debug_session()
        })
        .collect();

    Ok(sessions)
}

#[tauri::command]
pub fn get_debug_session(
    session_id: String,
    session_states: State<'_, SessionStatesMap>,
) -> Result<Option<DebugSessionUI>> {
    let states = session_states.lock().unwrap();

    if let Some(session_state) = states.get(&session_id) {
        let mut state = session_state.lock().unwrap();
        Ok(Some(state.to_debug_session()))
    } else {
        Ok(None)
    }
}

#[tauri::command]
pub fn start_debug_session(
    session_id: String,
    session_states: State<'_, SessionStatesMap>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session_state = {
        let states = session_states.lock().unwrap();
        states
            .get(&session_id)
            .cloned()
            .ok_or_else(|| Error::SessionNotFound(session_id.clone()))?
    };
    if super::guest_lifecycle::start(&session_state, &app_handle)? {
        return Ok(());
    }
    start_desktop(session_state, session_id, app_handle, None)
}

fn start_desktop(
    session_state: Arc<Mutex<SessionStateUI>>, session_id: String, app_handle: tauri::AppHandle,
    ticket: Option<uuid::Uuid>,
) -> Result<()> {

    let desktop = {
        let gate = crate::session::module_breakpoints::gate(&session_state);
        let _guard = gate.lock().unwrap();
        let mut state = session_state.lock().unwrap();
        if ticket.is_some_and(|id| !state.guest_lifecycle.consume(id)) { return Ok(()); }
        if !matches!(state.status, SessionStatusUI::Stopped | SessionStatusUI::Error(_)) {
            return Err(Error::InvalidSessionState("Session is already running".into()));
        }
        if state.desktop_exit.as_ref().is_some_and(|exit| !*exit.done.lock().unwrap()) {
            return schedule_desktop_start(&mut state, session_state.clone(), session_id, app_handle);
        }
        state.guest_lifecycle.cancel_pending_start();
        let owner = claim_primary(&mut state)?;
        state.reset();
        state.activity = crate::activity::ActivityRun::new(&state.id, Some(app_handle.clone()));
        owner
    };

    // Run-mode fork. Sandbox and local both stand up a server and point
    // `server_url` at it; remote uses the user-supplied URL untouched.
    let symbol_cfg = {
        let settings = app_handle.state::<crate::settings::SettingsState>();
        let settings = settings.lock().unwrap();
        settings.symbol_config()
    };

    let (sandbox_settings, launch_command, working_directory, is_local_run, etw_config, server_url_cur) = {
        let state = session_state.lock().unwrap();
        (
            state.sandbox.clone(),
            state.launch_command.clone(),
            state.working_directory.clone(),
            state.is_local_run,
            state.etw.clone(),
            state.server_url.clone(),
        )
    };

    // Standalone "ETW only" host session: has an ETW config but no debugger (not
    // sandbox, not local, no remote server). Launch the target under the elevated
    // tracer and return — no debug loop.
    if sandbox_settings.is_none()
        && !is_local_run
        && server_url_cur.is_empty()
        && etw_config.is_some()
    {
        let etw = etw_config.unwrap();
        {
            let mut state = session_state.lock().unwrap();
            state.status = SessionStatusUI::Running;
        }
        emit_session_event(&session_state, &app_handle);
        match crate::etw::start_standalone_etw(
            session_id.clone(),
            launch_command.clone(),
            etw,
            session_state.clone(),
            app_handle.clone(),
            desktop,
        ) {
            Ok(()) => info!("Standalone ETW session started: {}", session_id),
            Err(e) => {
                let msg = format!("Failed to start ETW: {e}");
                {
                    let mut state = session_state.lock().unwrap();
                    state.status = SessionStatusUI::Error(msg.clone());
                }
                crate::ui_logger::log_error(&app_handle, &msg, Some(session_id.clone()));
                crate::ui_logger::toast_error(&app_handle, &msg);
                emit_session_event(&session_state, &app_handle);
            }
        }
        return Ok(());
    }

    if let Some(settings) = sandbox_settings {
        // Windows Sandbox is a Windows feature. The UI greys the mode out off
        // Windows (`get_sandbox_status`), so this is only reachable through a
        // session record created elsewhere; fail it plainly.
        #[cfg(not(windows))]
        {
            let _ = (settings, &working_directory);
            return Err(Error::InvalidParameter(
                "Windows Sandbox mode is only available on Windows".to_string(),
            ));
        }
        // Booting a Windows Sandbox takes 15-30s (boot + networking + in-guest
        // server start). start_debug_session is a *synchronous* Tauri command, so
        // it runs on the main thread — provisioning inline froze the entire UI
        // until the target hit its first breakpoint. Instead: flip to an interim
        // Provisioning state now (a distinct badge, not a misleading "Running"),
        // hand the whole provision + start to a background thread, and return
        // immediately. That thread emits the real terminal status (Paused via the
        // debug loop, Running for run-only, or Error) when it finishes.
        #[cfg(windows)]
        {
            {
                let mut state = session_state.lock().unwrap();
                state.status = SessionStatusUI::Provisioning;
            }
            emit_session_event(&session_state, &app_handle);
            crate::ui_logger::toast_info(
                &app_handle,
                "Provisioning Windows Sandbox — this can take 15–30s…",
            );

            let session_state = session_state.clone();
            let app_handle = app_handle.clone();
            thread::spawn(move || {
                provision_sandbox_and_start(
                    session_state,
                    session_id,
                    settings,
                    launch_command,
                    working_directory,
                    symbol_cfg,
                    app_handle,
                    desktop,
                );
            });
            return Ok(());
        }
    } else if is_local_run {
        info!("Starting embedded server for local run session: {}", session_id);
        let server_handle = LocalServer::start_with_config(symbol_cfg)
            .map_err(|e| Error::ConnectionFailed(format!("Failed to start embedded server: {}", e)))?;

        let port = server_handle.port();
        let server_url = format!("127.0.0.1:{}", port);

        app_handle.state::<EmbeddedServersMap>().lock().unwrap().insert(session_id.clone(), server_handle);

        let mut state = session_state.lock().unwrap();
        state.server_url = server_url;
        state.embedded_server_port = Some(port);

        info!("Embedded server started on port {} for session {}", port, session_id);
    }

    // Non-invasive session: open the target for memory/enumeration only. Resolve
    // the live PID, mark the session Open, and return without a debug loop.
    {
        let (non_invasive, server_url, attach_pid, launch_command) = {
            let state = session_state.lock().unwrap();
            (state.non_invasive, state.server_url.clone(), state.attach_pid, state.launch_command.clone())
        };
        if non_invasive {
            let stored_pid = attach_pid.ok_or_else(|| {
                Error::InvalidSessionState("Non-invasive session requires a target PID".to_string())
            })?;
            // Resolve the live PID and register the process with the server
            // non-invasively — one temp connection for both — so modules, threads,
            // symbols, disassembly, PE info and call stacks are available without
            // attaching a debugger.
            let (pid, arch) = {
                let mut client = connect_temp_client(&server_url)?;
                let pid = resolve_open_pid(&mut client, stored_pid, &launch_command)?;
                client
                    .open_process(pid)
                    .map_err(|e| Error::ConnectionFailed(format!("Failed to open process {}: {}", pid, e)))?;
                // X86 for a WOW64 target; there is no debug event to learn it from.
                let arch = client.get_process_architecture(pid).ok();
                (pid, arch)
            };
            {
                let mut state = session_state.lock().unwrap();
                state.attach_pid = Some(pid);
                state.open_pid = Some(pid);
                state.arch = arch;
                state.status = SessionStatusUI::Open;
            }
            emit_session_event(&session_state, &app_handle);
            crate::ui_logger::log_info(
                &app_handle,
                &format!("Opened process {} non-invasively for session {}", pid, session_id),
                Some(session_id.clone()),
            );
            info!("Non-invasive session {} opened pid {}", session_id, pid);
            return Ok(());
        }
    }

    emit_session_event(&session_state, &app_handle);

    crate::ui_logger::log_info(
        &app_handle,
        &format!("Starting debug session: {}", session_id),
        Some(session_id.clone()),
    );

    spawn_debug_loop(session_state, app_handle, session_id, desktop);

    Ok(())
}

/// Spawn the blocking debug-session loop on its own thread and record the final
/// status when it exits. Shared by `start_debug_session` and `attach_open_session`.
fn spawn_debug_loop(
    session_state: Arc<Mutex<SessionStateUI>>,
    app_handle: tauri::AppHandle,
    session_id: String,
    desktop: DesktopOwner,
) {
    thread::spawn(move || {
        let _desktop = desktop;
        let result = run_debug_session(session_state.clone(), Some(app_handle.clone()));

        {
            let gate = crate::session::module_breakpoints::gate(&session_state);
            let _guard = gate.lock().unwrap();
            let mut state = session_state.lock().unwrap();
            match &result {
                Ok(_) => {
                    if !matches!(state.status, SessionStatusUI::Stopped | SessionStatusUI::Error(_)) {
                        state.status = SessionStatusUI::Stopped;
                    }
                    info!("Debug session {} ended", session_id);
                }
                Err(e) => {
                    // A user-initiated stop marks the session Stopped up front and
                    // then tears down the server, which surfaces here as a
                    // connection error. Keep it Stopped rather than flipping to a
                    // spurious Error.
                    if matches!(state.status, SessionStatusUI::Stopped) {
                        info!("Debug session {} stopped by user", session_id);
                    } else if !matches!(state.status, SessionStatusUI::Error(_)) {
                        state.status = SessionStatusUI::Error(e.to_string());
                        let error_message = format!("Debug session {} failed: {}", session_id, e);
                        error!("{}", &error_message);
                        crate::ui_logger::log_error(&app_handle, &error_message, Some(session_id.clone()));
                        crate::ui_logger::toast_error(&app_handle, &error_message);
                    }
                    state.clear_breakpoint_bindings();
                }
            }
            state.debug_result = Some(match &state.status {
                SessionStatusUI::Error(message) => Err(message.clone()),
                _ => result.map_err(|e| e.to_string()),
            });
        }
        emit_session_event(&session_state, &app_handle);

        // If this was a sandbox session, tear the VM down now that the debug
        // loop has ended — the target exited, or failed to start. Without this
        // the sandbox leaks (only one per user is allowed) and blocks the next
        // sandbox session until the whole app is restarted. A user-initiated
        // Stop already removed the handle in `stop_debug_session`, so this is
        // a harmless no-op in that path.
        crate::sandbox::teardown(&app_handle.state::<SandboxHandlesMap>(), &session_id);
    });
}

/// Provision a Windows Sandbox for `session_id`, then either start the debug loop
/// (debug mode) or mark the session Running (run-only). Runs on a background
/// thread spawned by `start_debug_session` so booting the VM (15-30s) never
/// blocks the UI thread. The session is already in the interim Running state.
#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
fn provision_sandbox_and_start(
    session_state: Arc<Mutex<SessionStateUI>>,
    session_id: String,
    settings: SandboxSettings,
    launch_command: String,
    working_directory: Option<String>,
    symbol_cfg: joybug_core::SymbolConfig,
    app_handle: tauri::AppHandle,
    desktop: DesktopOwner,
) {
    info!("Provisioning Windows Sandbox for session: {}", session_id);
    let handle = match crate::sandbox::provision(
        &session_id,
        &settings,
        &launch_command,
        working_directory.as_deref(),
        &symbol_cfg,
    ) {
        Ok(handle) => handle,
        Err(e) => {
            // Provisioning failures (bad mount, no wsb, a still-running sandbox,
            // an unreachable guest server) surface as an Error state + toast +
            // log — never a silent drop back to Stopped.
            let msg = format!("Sandbox provisioning failed: {}", e);
            error!("{}", msg);
            {
                let mut state = session_state.lock().unwrap();
                if matches!(state.status, SessionStatusUI::Stopped) {
                    return;
                }
                state.status = SessionStatusUI::Error(msg.clone());
            }
            crate::ui_logger::log_error(&app_handle, &msg, Some(session_id.clone()));
            crate::ui_logger::toast_error(&app_handle, &msg);
            emit_session_event(&session_state, &app_handle);
            return;
        }
    };

    // If the user stopped the session while we were provisioning (the interim
    // Running state let them press Stop), tear the fresh VM back down instead of
    // attaching to a session that's already gone — otherwise it leaks a sandbox.
    if matches!(session_state.lock().unwrap().status, SessionStatusUI::Stopped) {
        info!("Sandbox for session {} provisioned but the session was stopped meanwhile; tearing it down", session_id);
        drop(handle); // RunningSandbox::Drop → wsb stop
        return;
    }

    let mut handle = handle;
    let is_debug = handle.debug;
    let sandbox_id = handle.sandbox.id().to_string();
    let run_only_cmd = handle.run_only_launch_cmd.take();
    {
        let mut state = session_state.lock().unwrap();
        state.server_url = handle.server_url.clone();
        if is_debug {
            state.effective_launch_command = Some(handle.guest_launch_command.clone());
            state.effective_working_directory = handle.guest_working_directory.clone();
        }
    }
    app_handle
        .state::<SandboxHandlesMap>()
        .lock()
        .unwrap()
        .insert(session_id.clone(), handle);

    if !is_debug {
        // Run-only ("just launch") sandbox session: no debugger, no debug loop. The
        // target runs (visibly) under the ETW tracer. A watcher thread owns the
        // tracer's blocking exec — when the target exits, the exec returns and the
        // session ends + the VM is torn down. Without this the session would sit in
        // Running forever after the target exited (no debug loop to unwind it).
        {
            let mut state = session_state.lock().unwrap();
            state.status = SessionStatusUI::Running;
        }
        emit_session_event(&session_state, &app_handle);
        crate::ui_logger::log_info(
            &app_handle,
            &format!("Starting target in sandbox without a debugger: {}", session_id),
            Some(session_id.clone()),
        );
        info!("Sandbox run-only session started: {}", session_id);

        if let Some(tracer_cmd) = run_only_cmd {
            let session_state = session_state.clone();
            let app_handle = app_handle.clone();
            let session_id = session_id.clone();
            thread::spawn(move || {
                let _desktop = desktop;
                // Blocks for the target's whole lifetime. ExistingLogin so the
                // target is visible on the desktop the viewer shows.
                let result = crate::sandbox::exec_blocking(
                    &sandbox_id,
                    &tracer_cmd,
                    crate::sandbox::RunAs::ExistingLogin,
                )
                .map_err(|e| format!("Sandbox execution failed: {e}"))
                .and_then(|code| run_only_outcome(&crate::sandbox::io_events_path(&session_id), code));
                // Stop marks the session before killing the VM. Its resulting
                // transport error must not replace the user's Stopped outcome.
                {
                    let mut state = session_state.lock().unwrap();
                    if !matches!(state.status, SessionStatusUI::Stopped | SessionStatusUI::Error(_)) {
                        state.clear_runtime_caches();
                        state.debug_result = Some(result.as_ref().map(|_| ()).map_err(Clone::clone));
                        match &result {
                            Ok(message) => {
                                state.status = SessionStatusUI::Stopped;
                                crate::ui_logger::log_info(&app_handle, message, Some(session_id.clone()));
                                crate::ui_logger::toast_info(&app_handle, message);
                            }
                            Err(message) => {
                                state.status = SessionStatusUI::Error(message.clone());
                                crate::ui_logger::log_error(&app_handle, message, Some(session_id.clone()));
                                crate::ui_logger::toast_error(&app_handle, message);
                            }
                        }
                    }
                }
                emit_session_event(&session_state, &app_handle);
                crate::sandbox::teardown(&app_handle.state::<SandboxHandlesMap>(), &session_id);
            });
        }
        return;
    }

    info!("Sandbox server ready for session {}", session_id);
    emit_session_event(&session_state, &app_handle);
    crate::ui_logger::log_info(
        &app_handle,
        &format!("Starting debug session: {}", session_id),
        Some(session_id.clone()),
    );
    spawn_debug_loop(session_state, app_handle, session_id, desktop);
}

/// Prove that the collector ran before attributing its exit code to the target.
/// Only the ambiguous collector spawn-failure code needs a full capture scan.
#[cfg(windows)]
fn run_only_outcome(path: &std::path::Path, code: i32) -> std::result::Result<String, String> {
    use std::io::BufRead;

    let status = joybug_core::formatting::process_exit_status(code as u32);
    let file = std::fs::File::open(path)
        .map_err(|e| format!("Sandbox collector failed to start (exit {status}): could not read '{}': {e}", path.display()))?;
    let mut started = false;
    let mut completed = false;
    for line in std::io::BufReader::new(file).lines() {
        let line = line.map_err(|e| format!("Could not read sandbox collector outcome (exit {status}): {e}"))?;
        if !line.contains("\"tracer\"") {
            continue;
        }
        let Some(event) = joybug_core::sandbox::TraceEvent::from_json_line(&line) else { continue };
        if event.kind != "tracer" {
            continue;
        }
        match event.op.as_str() {
            "error" => {
                return Err(format!(
                    "Sandbox collector failed (exit {status}): {}",
                    event.message.unwrap_or(line),
                ));
            }
            "start" => {
                started = true;
                if code != 3 {
                    break;
                }
            }
            "done" => completed = true,
            _ => {}
        }
    }
    if !started {
        return Err(format!("Sandbox collector never started: no tracer.start record (exit {status})"));
    }
    if code == 3 && !completed {
        return Err(format!("Sandbox collector exited with {status} without completing; target exit is unknown"));
    }
    if joybug_core::formatting::loader_failure(code as u32).is_some() {
        Err(format!("Sandbox target failed during Windows loading: {status}"))
    } else {
        Ok(format!("Sandbox target exited with code {status}"))
    }
}

/// Promote a non-invasive `Open` session to a full attached debug session on the
/// same PID: release the non-invasive registration, then run the debug loop
/// (which attaches via `attach_pid`). Enables breakpoints, stepping and Detach.
#[tauri::command]
pub fn attach_open_session(
    session_id: String,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session_state = {
        let states = session_states.lock().unwrap();
        states.get(&session_id).cloned().ok_or_else(|| Error::SessionNotFound(session_id.clone()))?
    };

    let (desktop, server_url, pid, retired) = {
        let mut state = session_state.lock().unwrap();
        if !state.non_invasive || !matches!(state.status, SessionStatusUI::Open) {
            return Err(Error::InvalidSessionState("Session is not a non-invasive Open session".to_string()));
        }
        let pid = state.open_pid.or(state.attach_pid)
            .ok_or_else(|| Error::InvalidSessionState("No target PID to attach to".to_string()))?;
        let desktop = claim_primary(&mut state)?;
        let retired = oob_pool.take(&session_id);
        state.activity = crate::activity::ActivityRun::new(&state.id, Some(app_handle.clone()));
        state.non_invasive = false;
        state.open_pid = None;
        state.attach_pid = Some(pid);
        state.status = SessionStatusUI::Running;
        (desktop, state.server_url.clone(), pid, retired)
    };

    // Drop the pooled OOB connections and release the non-invasive process entry so
    // the debug loop's DebugActiveProcess can take over cleanly.
    drop(retired);
    if let Ok(mut client) = connect_temp_client(&server_url) {
        let _ = client.close_process(pid);
    }

    emit_session_event(&session_state, &app_handle);
    crate::ui_logger::log_info(&app_handle, &format!("Attaching to process {}", pid), Some(session_id.clone()));

    spawn_debug_loop(session_state, app_handle, session_id, desktop);
    Ok(())
}

#[tauri::command]
pub fn stop_debug_session(
    session_id: String,
    session_states: State<'_, SessionStatesMap>,
    embedded_servers: State<'_, EmbeddedServersMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session_state = {
        let states = session_states.lock().unwrap();
        states.get(&session_id).cloned()
    };
    if session_state.as_ref().is_some_and(|session| {
        super::guest_lifecycle::stop(session, &app_handle, super::guest_lifecycle::Stop::User)
    }) {
        return Ok(());
    }

    let _desktop = session_state.as_ref().map(desktop_work).transpose()?;
    if let Some(session_state) = session_state {
        let bp_gate = crate::session::module_breakpoints::gate(&session_state);
        let bp_guard = bp_gate.lock().unwrap();
        // Snapshot the target before teardown.
        let (pid, server_url, non_invasive, already_stopped, retired) = {
            let mut state = session_state.lock().unwrap();
            let pid = state.current_event.as_ref().map(|ev| ev.pid()).or(state.open_pid).unwrap_or(0);
            let target = (pid, state.server_url.clone(), state.non_invasive, matches!(state.status, SessionStatusUI::Stopped), oob_pool.take(&session_id));
            state.guest_lifecycle.cancel_pending_start();
            if let Some(sender) = state.ui_sender.take() {
                info!("Stopping session by dropping the step_sender.");
                let _ = sender.send(UICommand::Stop.into());
            }
            // Mark the session Stopped immediately (not only for non-invasive
            // sessions). A running target's debug-loop thread only flips the
            // status once it unwinds; until then, the still-mounted UI keeps
            // firing background OOB polls that slow-fail against the dying
            // server and serialise ahead of this stop/delete. Marking Stopped
            // now makes those polls short-circuit (see `oob_pid`) and updates
            // the UI at once.
            state.status = SessionStatusUI::Stopped;
            // Free the per-run heap caches now, not on the next start — a
            // stopped session must not keep holding module images, event
            // history, or annotation caches for a dead target. (The debug-loop
            // thread may still be unwinding; its clean-exit path clears again.)
            state.clear_runtime_caches();
            target
        };
        drop(retired);
        emit_session_event(&session_state, &app_handle);
        crate::session::breakpoints::emit_breakpoints_event_from_state(&session_state, &app_handle);
        drop(bp_guard);

        // Terminate an invasive target so stopping a *running* session doesn't
        // leak the debuggee, and so a debug loop blocked in WaitForDebugEvent
        // unwinds on the resulting exit event (paused loops unwind via the Stop
        // command above). Sent over a fresh OOB connection while the server is
        // still up. Non-invasive sessions only opened the process read-only, so
        // they are left running (see [[server-side-continuous-ops]]).
        if pid != 0 && !non_invasive && !already_stopped {
            if let Err(e) = send_out_of_band_request(&server_url, DebuggerRequest::TerminateProcess { pid }) {
                warn!("stop: terminating target pid {} failed (already gone?): {}", pid, e);
            }
        }

        // Bind the handle out of the map lock before stopping it, so a slow
        // server shutdown never holds the embedded-servers mutex.
        let server_handle = embedded_servers.lock().unwrap().remove(&session_id);
        if let Some(mut server_handle) = server_handle {
            info!("Stopping embedded server for session {}", session_id);
            server_handle.stop();
        }

        // Tear down the sandbox VM, if this was a sandbox session. The handle is
        // removed inline (a map op), but the drop runs on a background thread:
        // this is a sync command on the main thread and the handle's drop blocks
        // on `wsb stop`, which takes seconds and would freeze the UI. Non-sandbox
        // sessions (the common case) find no handle and skip the spawn.
        let sandbox_handle = app_handle
            .state::<SandboxHandlesMap>()
            .lock()
            .unwrap()
            .remove(&session_id);
        if let Some(sandbox_handle) = sandbox_handle {
            info!("stopping Windows Sandbox for session {}", session_id);
            thread::spawn(move || drop(sandbox_handle));
        }
    }
    Ok(())
}

/// Restart a session: stop it (terminating the target), wait for the old
/// debug-loop thread to fully unwind, then start a fresh run. The wait happens
/// on a background thread — the command returns immediately and the UI follows
/// along via `session-updated` events.
#[tauri::command]
pub fn restart_debug_session(
    session_id: String,
    session_states: State<'_, SessionStatesMap>,
    embedded_servers: State<'_, EmbeddedServersMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session_state = super::get_session_arc(&session_id, &session_states)?;
    if super::guest_lifecycle::stop(&session_state, &app_handle, super::guest_lifecycle::Stop::Restart) {
        return Ok(());
    }

    let _desktop = desktop_work(&session_state)?;
    stop_debug_session(
        session_id.clone(),
        session_states,
        embedded_servers,
        oob_pool,
        app_handle.clone(),
    )?;

    let mut state = session_state.lock().unwrap();
    schedule_desktop_start(&mut state, session_state.clone(), session_id, app_handle)
}

/// A displayed Stopped state can precede the last write of a watcher or the
/// primary loop. Start and Restart both wait off ingress. Stop/Edit invalidates
/// the pending ticket before a delayed worker can start a replacement.
fn schedule_desktop_start(
    state: &mut SessionStateUI, session_state: Arc<Mutex<SessionStateUI>>,
    session_id: String, app_handle: tauri::AppHandle,
) -> Result<()> {
    let mode = state.guest_lifecycle.desktop_use()?;
    let ticket = state.guest_lifecycle.schedule();
    let previous = state.desktop_exit.clone();
    thread::spawn(move || {
        let _mode = mode;
        if let Some(exit) = previous {
            let (done, _) = exit.wake.wait_timeout_while(
                exit.done.lock().unwrap(), std::time::Duration::from_secs(15), |done| !*done,
            ).unwrap();
            if !*done {
                drop(done);
                if !session_state.lock().unwrap().guest_lifecycle.consume(ticket) { return; }
                let msg = format!("Start aborted: session {} did not stop within 15s", session_id);
                error!("{}", msg);
                crate::ui_logger::toast_error(&app_handle, &msg);
                return;
            }
        }

        if let Err(e) = start_desktop(session_state, session_id.clone(), app_handle.clone(), Some(ticket)) {
            let msg = format!("Failed to start session {}: {}", session_id, e);
            error!("{}", msg);
            crate::ui_logger::toast_error(&app_handle, &msg);
        }
    });

    Ok(())
}

// These two handlers are called *directly* by debugger_ipc. A generated
// async command defers argument parsing and admission alike to its first poll.
pub(crate) fn pause_debug_session(invoke: tauri::ipc::Invoke) -> bool {
    event_control(invoke, ProcessControl::Pause, "pause_debug_session")
}

pub(crate) fn terminate_debug_session(invoke: tauri::ipc::Invoke) -> bool {
    event_control(invoke, ProcessControl::Terminate, "terminate_debug_session")
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ProcessControl { Pause, Terminate }

fn event_control(invoke: tauri::ipc::Invoke, action: ProcessControl, command: &'static str) -> bool {
    let id = match super::ingress_arg::<String>(&invoke, command, "sessionId") {
        Ok(id) => id,
        Err(e) => { invoke.resolver.invoke_error(e); return true; }
    };
    let app = invoke.message.webview_ref().app_handle().clone();
    let session = app.state::<SessionStatesMap>().lock().unwrap().get(&id).cloned();
    let Some(session) = session else {
        match action {
            ProcessControl::Pause => invoke.resolver.reject(Error::SessionNotFound(id)),
            ProcessControl::Terminate => invoke.resolver.resolve(()),
        }
        return true;
    };

    let mut state = session.lock().unwrap();
    if action == ProcessControl::Terminate && state.linux_guest.is_some() {
        let work = super::guest_lifecycle::terminate_on_ingress(&mut state);
        drop(state);
        emit_session_event(&session, &app);
        if let Some(retired) = work {
            invoke.resolver.respond_async(async move {
                super::run_blocking(move || { retired.finish(); Ok(()) }).await.map_err(Into::into)
            });
        } else {
            invoke.resolver.resolve(());
        }
        return true;
    }

    let target = super::PinnedConnector::for_event(&mut state);
    drop(state);
    let (target, pid) = match target {
        Ok(Some(target)) => target,
        Ok(None) => {
            match action {
                ProcessControl::Pause => invoke.resolver.reject(Error::InvalidSessionState("No active process to pause".into())),
                ProcessControl::Terminate => invoke.resolver.resolve(()),
            }
            return true;
        }
        Err(e) => { invoke.resolver.reject(e); return true; }
    };
    invoke.resolver.respond_async(async move {
        super::run_blocking(move || {
            let request = match action {
                ProcessControl::Pause => DebuggerRequest::BreakInto { pid },
                ProcessControl::Terminate => DebuggerRequest::TerminateProcess { pid },
            };
            let result = target.open(&session).and_then(|mut client| control_request(&mut client, request));
            match (action, result) {
                (ProcessControl::Pause, Err(e)) => return Err(e),
                (ProcessControl::Pause, Ok(())) => crate::ui_logger::log_info(&app, "Pause signal sent", Some(id)),
                (ProcessControl::Terminate, Err(e)) => crate::ui_logger::log_error(&app, &format!("Failed to terminate: {e}"), Some(id)),
                (ProcessControl::Terminate, Ok(())) => crate::ui_logger::log_info(&app, "Terminate signal sent", Some(id)),
            }
            Ok(())
        }).await.map_err(Into::into)
    });
    true
}

/// Detach the debugger from the target, leaving it running. Requires the session
/// to be paused: the detach request is sent over the session's own connection from
/// inside the paused debug loop, then the loop exits cleanly.
#[tauri::command]
pub fn detach_debug_session(
    session_id: String,
    session_states: State<'_, SessionStatesMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    // A managed run owns its own slots: keep them until the tracer confirms
    // detach. A refused detach leaves a usable paused session.
    if super::get_session_arc(&session_id, &session_states)?.lock().unwrap().linux_guest.is_none() {
        oob_pool.remove(&session_id);
    }

    super::send_paused_command(&session_id, &session_states, UICommand::Detach)?;

    crate::ui_logger::log_info(&app_handle, "Detach requested", Some(session_id));
    Ok(())
}

/// Write a minidump of the paused target to `path`. The result (size, or the
/// dbghelp error) comes back as a toast + session-log line from the session loop.
#[tauri::command]
pub fn write_minidump(
    session_id: String,
    path: String,
    full_memory: bool,
    session_states: State<'_, SessionStatesMap>,
) -> Result<()> {
    let kind = if full_memory { MinidumpKind::Full } else { MinidumpKind::Mini };
    super::send_paused_command_with(&session_id, &session_states, |s| UICommand::WriteMinidump {
        path, kind, run: s.activity.clone(),
    })
}

/// Enumerate running processes so the UI can offer an attach target. Connects to
/// `server_url` when given (remote server); otherwise spins up a short-lived
/// embedded server just to list processes locally.
#[tauri::command]
pub fn list_processes(
    server_url: Option<String>,
) -> std::result::Result<Vec<joybug_core::protocol::ProcessInfo>, String> {
    let url = server_url.filter(|s| !s.trim().is_empty());

    let mut temp_server: Option<LocalServer> = None;
    let effective_url = match url {
        Some(u) => u,
        None => {
            let server = LocalServer::start()
                .map_err(|e| format!("Failed to start embedded server: {}", e))?;
            let u = format!("127.0.0.1:{}", server.port());
            temp_server = Some(server);
            u
        }
    };

    let result = (|| {
        let mut client = connect_temp_client(&effective_url).map_err(|e| e.to_string())?;
        let mut processes = client.list_processes().map_err(|e| e.to_string())?;
        processes.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        Ok::<_, String>(processes)
    })();

    if let Some(mut server) = temp_server {
        server.stop();
    }

    result
}

/// Connect a throwaway joybug-core client to `server_url` for a single one-shot
/// request. The temp session state is untracked and carries no launch command.
fn connect_temp_client(server_url: &str) -> Result<crate::session::types::DebugSession> {
    let tmp_state = Arc::new(Mutex::new(SessionStateUI::new(SessionInit {
        id: format!("tmp_{}", chrono::Utc::now().timestamp_millis()),
        name: "tmp".to_string(),
        server_url: server_url.to_string(),
        launch_command: "".to_string(),
        working_directory: None,
        environment: None,
        is_local_run: false,
        attach_pid: None,
        non_invasive: false,
        jit_event_handle: None,
        sandbox: None,
        etw: None,
        linux_guest: None,
    })));
    joybug_core::protocol_io::DebugSession::new(tmp_state, Some(server_url))
        .map_err(|e| Error::ConnectionFailed(e.to_string()))
}

/// Resolve which live PID a non-invasive session should open. Same policy as
/// `runner::resolve_attach_pid`: prefer the stored PID if still alive, else match
/// uniquely by image name (zero/several matches are surfaced as an error).
fn resolve_open_pid(
    client: &mut crate::session::types::DebugSession,
    stored_pid: u32,
    target_name: &str,
) -> Result<u32> {
    let processes = client
        .list_processes()
        .map_err(|e| Error::ConnectionFailed(format!("Failed to list processes: {}", e)))?;
    crate::session::helpers::match_target_pid(&processes, stored_pid, target_name)
        .map_err(Error::InvalidSessionState)
}

fn send_out_of_band_request(server_url: &str, req: DebuggerRequest) -> Result<()> {
    let mut client = connect_temp_client(server_url)?;
    control_request(&mut client, req)
}

fn control_request(client: &mut crate::session::types::DebugSession, req: DebuggerRequest) -> Result<()> {
    let response = client.send_and_receive(&req).map_err(|e| Error::ConnectionFailed(e.to_string()))?;
    joybug_core::protocol_io::expect_ack("Debugger control", response).map_err(|e| Error::TargetOperation(e.to_string()))
}

#[tauri::command]
pub async fn delete_debug_session(
    session_id: String,
    session_states: State<'_, SessionStatesMap>,
    embedded_servers: State<'_, EmbeddedServersMap>,
    host_tracers: State<'_, crate::state::HostTracersMap>,
    oob_pool: State<'_, super::OobPool>,
    app_handle: tauri::AppHandle,
) -> Result<()> {
    let session = { session_states.lock().unwrap().get(&session_id).cloned() };
    let Some(session) = session else { return Ok(()) };
    let app = app_handle.clone();
    let owned = session.clone();
    let guest = super::run_blocking(move || {
        Ok(super::guest_lifecycle::stop(&owned, &app, super::guest_lifecycle::Stop::Delete))
    }).await?;
    // Keep the source mode pinned through registry removal; an edit must
    // not convert and launch a managed target between desktop Stop and Delete.
    let _desktop = if guest { None } else { Some(desktop_work(&session)?) };
    if !guest {
        stop_debug_session(session_id.clone(), session_states.clone(), embedded_servers.clone(), oob_pool.clone(), app_handle.clone())?;
    }

    // A plain stop keeps the resident host-ETW tracer alive (restart reuses it);
    // deleting the session is the point to actually shut it down.
    crate::etw::stop_host_tracer(&host_tracers, &session_id);
    super::etw_trace::evict_cursors(&session_id);

    // Join any definition commit already in progress and bar later ones before
    // unregistering. Never wait for the session mutex with the registry held.
    if !guest {
        session.lock().unwrap().guest_lifecycle.mark_deleted();
    }
    if session_states.lock().unwrap().remove(&session_id).is_some() {
        info!("Successfully deleted session: {}", session_id);
        if let Err(e) = app_handle.emit("session-removed", &session_id) {
            error!("Failed to emit session-removed event: {}", e);
        }
        Ok(())
    } else {
        info!("Attempted to delete a session that was not found: {}", session_id);
        Ok(())
    }
}

#[cfg(test)]
mod managed_mode_tests {
    use super::*;

    #[test]
    fn stopped_status_does_not_release_a_draining_primary() {
        let mut session = SessionStateUI::new(SessionInit {
            id: "run".into(), name: "run".into(), server_url: String::new(),
            launch_command: String::new(), working_directory: None, environment: None,
            is_local_run: true, attach_pid: None, non_invasive: false, jit_event_handle: None,
            sandbox: None, etw: None, linux_guest: None,
        });
        let old = claim_primary(&mut session).unwrap();
        let independent = session.activity.begin(crate::activity::ActivityKind::ImagePatches);
        session.reset();
        assert!(claim_primary(&mut session).is_err());
        drop(old);
        let replacement = claim_primary(&mut session).unwrap();
        drop(independent);
        assert!(claim_primary(&mut session).is_err());
        drop(replacement);
    }

    #[test]
    fn conversion_retires_only_the_previous_desktop_resources() {
        let servers = EmbeddedServersMap::default();
        let server = LocalServer::start().unwrap();
        let address = server.address().to_owned();
        servers.lock().unwrap().insert("converted".into(), server);
        let pool = super::super::OobPool::default();
        let _old = pool.lanes("converted", 1);
        let _other = pool.lanes("other", 2);
        retire_desktop_resources("converted", &pool, &servers, &Default::default(), &Default::default());
        assert!(servers.lock().unwrap().is_empty());
        assert!(std::net::TcpStream::connect(address).is_err());
        let runs = pool.runs.lock().unwrap();
        assert!(!runs.contains_key("converted"));
        assert!(runs.contains_key("other"));
    }

    #[test]
    fn held_scan_and_symbol_reads_do_not_block_a_new_run() {
        use super::super::{OobLane, OobPool};
        let pool = OobPool::default();
        let old = pool.lanes("session", 1);
        let _scan = old[OobLane::Scan as usize].lock().unwrap();
        let _symbols = old[OobLane::Symbols as usize].lock().unwrap();
        assert!(old[OobLane::Live as usize].try_lock().is_ok());
        let replacement = pool.lanes("session", 2);
        assert!(replacement[OobLane::Scan as usize].try_lock().is_ok());
        assert!(replacement[OobLane::Symbols as usize].try_lock().is_ok());
    }

    #[test]
    fn managed_modes_accept_only_guest_launch_intent() {
        let guest = LinuxGuest::Wsl { distribution: "Test Distro".into() };
        let validate = |local, url, attach, open, jit, sandbox, etw| {
            validate_guest_mode(Some(&guest), "./hello", local, url, attach, open, jit, sandbox, etw)
        };
        assert!(validate(false, "", None, false, None, false, false).is_ok());
        assert!(validate(true, "", None, false, None, false, false).is_err());
        assert!(validate(false, "localhost:1000", None, false, None, false, false).is_err());
        assert!(validate(false, "", Some(17), false, None, false, false).is_err());
        assert!(validate(false, "", None, true, None, false, false).is_err());
        assert!(validate(false, "", None, false, Some(1), false, false).is_err());
        assert!(validate(false, "", None, false, None, true, false).is_err());
        assert!(validate(false, "", None, false, None, false, true).is_err());
        assert!(validate_guest_mode(Some(&guest), "  ", false, "", None, false, None, false, false).is_err());
    }
}

#[cfg(all(test, windows))]
mod run_only_outcome_tests {
    use super::run_only_outcome;
    use crate::test_util::TempDir;

    #[test]
    fn loader_failure_is_an_error_but_application_returns_are_not() {
        let temp = TempDir::new("sandbox-outcome");
        let path = temp.file("trace.jsonl", b"{\"kind\":\"tracer\",\"op\":\"start\"}\n{\"kind\":\"tracer\",\"op\":\"done\"}\n");
        assert!(run_only_outcome(&path, 0xC0000135u32 as i32).is_err());
        for code in [0, 1, 3] {
            assert!(run_only_outcome(&path, code).is_ok(), "application exit {code}");
        }
    }

    #[test]
    fn collector_spawn_failure_is_not_a_target_return_of_three() {
        let temp = TempDir::new("sandbox-collector-failure");
        let failed = temp.file("failed.jsonl", b"{\"kind\":\"tracer\",\"op\":\"start\"}\n{\"kind\":\"tracer\",\"op\":\"error\",\"message\":\"failed to launch target\"}\n");
        let interrupted = temp.file("interrupted.jsonl", b"{\"kind\":\"tracer\",\"op\":\"start\"}\n");
        let never_started = temp.file("never-started.jsonl", b"");
        assert!(run_only_outcome(&failed, 3).is_err());
        assert!(run_only_outcome(&interrupted, 3).is_err());
        assert!(run_only_outcome(&never_started, 0).is_err());
    }
}
