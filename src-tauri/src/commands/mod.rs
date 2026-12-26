mod bookmarks;
mod breakpoints;
mod coverage;
mod decompile;
mod disassembly;
mod emulation;
#[cfg(windows)]
mod etw_trace;
#[cfg(not(windows))]
#[path = "etw_trace_unsupported.rs"]
mod etw_trace;
mod graph;
mod guest_lifecycle;
pub(crate) mod guest_ipc;
mod instruction_help;
mod jit_debugger;
mod jobs;
mod logging;
mod memory;
mod patches;
mod pe_file;
mod platform;
mod process_objects;
mod raw_file;
mod sandbox;
mod self_update;
mod session_lifecycle;
mod settings;
mod source;
mod source_index;
mod stepping;
mod symbols;
mod telemetry;
mod threads;
pub(crate) mod types;
mod type_system;
pub(crate) mod updates;
mod watchpoints;
mod window_state;

pub use bookmarks::*;
pub use breakpoints::*;
pub use coverage::*;
pub use decompile::*;
pub use disassembly::*;
pub use emulation::*;
pub use etw_trace::*;
pub use instruction_help::*;
pub use jit_debugger::*;
pub use jobs::{Cancel, CoalescedJobs};
pub use logging::*;
pub use memory::*;
pub use patches::*;
pub use pe_file::*;
pub use platform::*;
pub use process_objects::*;
pub use raw_file::*;
pub use sandbox::*;
pub use self_update::*;
pub use session_lifecycle::*;
pub use settings::*;
pub use source::*;
pub use stepping::*;
pub use symbols::*;
pub use telemetry::*;
pub use threads::*;
pub use type_system::*;
pub use updates::*;
pub use watchpoints::*;
pub use window_state::*;

pub(crate) use guest_lifecycle::{GuestLifecycle, shutdown_guest_sessions};
use std::sync::{Arc, Mutex};
use crate::error::{Error, Result};
use crate::session::UICommand;
use crate::state::{SessionStateUI, SessionStatesMap, SessionStatusUI};

/// A captured run endpoint. An empty guest URL can never become the TCP
/// default; every lane of that run is opened by its exact provider lease.
pub(crate) enum SessionConnector {
    Tcp(String),
    Guest(Arc<crate::linux_guest::GuestRun>),
}

impl SessionConnector {
    pub(crate) fn for_state(state: &SessionStateUI) -> Result<Self> {
        if state.linux_guest.is_none() {
            return Ok(Self::Tcp(state.server_url.clone()));
        }
        state.guest_lifecycle.active_run().map(Self::Guest)
            .ok_or_else(|| Error::InvalidSessionState("Guest process unavailable".into()))
    }

    fn connect(&self, state: &Arc<Mutex<SessionStateUI>>) -> Result<crate::session::types::DebugSession> {
        use joybug_core::protocol_io::DebugSession;
        match self {
            Self::Tcp(url) => DebugSession::new(state.clone(), Some(url)),
            Self::Guest(run) => DebugSession::from_stream(state.clone(), run.connect().map_err(Error::ConnectionFailed)?),
        }.map_err(|e| Error::ConnectionFailed(e.to_string()))
    }

    pub(crate) fn primary(&self, state: &Arc<Mutex<SessionStateUI>>) -> Result<crate::session::types::DebugSession> {
        let client = self.connect(state)?;
        if let Self::Guest(run) = self {
            let exit = client.stream.lock().unwrap().relay_exit()
                .ok_or_else(|| Error::ConnectionFailed("Guest primary is not a relay".into()))?;
            let wake = guest_lifecycle::wake_on_disconnect(state, run);
            tauri::async_runtime::spawn(async move {
                if let Some(cause) = exit.wait().await { wake(cause); }
            });
        }
        Ok(client)
    }

    fn oob(&self, state: &Arc<Mutex<SessionStateUI>>) -> Result<crate::session::types::DebugSession> {
        let client = self.connect(state)?;
        client.set_read_timeout(Some(std::time::Duration::from_secs(30)))
            .map_err(|e| Error::ConnectionFailed(e.to_string()))?;
        Ok(client)
    }
}

fn check_guest_command(state: &SessionStateUI, command: &UICommand) -> Result<()> {
    if state.linux_guest.is_none() { return Ok(()); }
    if matches!(command, UICommand::ToggleBreakpoint { .. } | UICommand::SetBreakpoints { .. } | UICommand::SyncAutoBreakpoints) {
        return Err(Error::InvalidSessionState("Managed guest breakpoints require an exact module symbol name".into()));
    }
    if command.mutates_target() || matches!(command,
        UICommand::SetHardwareBreakpoint { .. } | UICommand::StartWatchpointTrace { .. }
        | UICommand::StopWatchpointTrace { .. } | UICommand::ToggleBookmarkLock { .. }
    ) {
        return Err(Error::InvalidSessionState("This operation is disabled for managed guest debugging".into()));
    }
    if let UICommand::SelectThread { tid } | UICommand::GetThreadCallStack { tid, .. } = command {
        if !state.current_event.as_ref().is_some_and(|event| event.tid() == *tid)
            && !state.threads.iter().any(|thread| thread.tid == *tid)
        {
            return Err(Error::InvalidParameter("Thread does not belong to the guest process".into()));
        }
    }
    Ok(())
}

/// Parse a hex string (with or without "0x" prefix) into u64.
pub(crate) fn parse_hex_u64(s: &str, label: &str) -> Result<u64> {
    u64::from_str_radix(s.trim_start_matches("0x").trim_start_matches("0X"), 16)
        .map_err(|e| Error::InvalidParameter(format!("Invalid {} '{}': {}", label, s, e)))
}

/// Argument parsing for controls admitted directly by the invoke handler.
/// Use the same deserializer and ACL context as `#[tauri::command]`.
pub(super) fn ingress_arg<'a, T: tauri::ipc::CommandArg<'a, tauri::Wry>>(
    invoke: &'a tauri::ipc::Invoke, command: &'static str, key: &'static str,
) -> std::result::Result<T, tauri::ipc::InvokeError> {
    T::from_command(tauri::ipc::CommandItem {
        plugin: None, name: command, key, message: &invoke.message, acl: &invoke.acl,
    })
}

/// Await `f` on the blocking pool. Heavy filesystem/parse work in an async
/// command must hop here — an async body with no awaits runs its whole
/// duration on a shared async-runtime worker, head-of-line-blocking every
/// other async command.
pub(crate) async fn run_blocking<R: Send + 'static>(
    f: impl FnOnce() -> Result<R> + Send + 'static,
) -> Result<R> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| Error::InternalCommunication(format!("Blocking task failed: {}", e)))?
}

/// Sends a UICommand to a paused session. Shared helper for breakpoint, symbol, and disassembly commands.
fn send_paused_command(
    session_id: &str,
    session_states: &SessionStatesMap,
    command: UICommand,
) -> Result<()> {
    send_paused_command_with(session_id, session_states, |_| command)
}

fn send_paused_command_with(
    session_id: &str,
    session_states: &SessionStatesMap,
    make_command: impl FnOnce(&SessionStateUI) -> UICommand,
) -> Result<()> {
    send_paused_for_run(session_id, session_states, None, make_command)
}

fn check_run(state: &SessionStateUI, expected_run: Option<u64>) -> Result<()> {
    if expected_run.is_some_and(|expected| expected != state.activity.id()) {
        return Err(Error::InvalidSessionState("Process changed".into()));
    }
    Ok(())
}

/// Bind the caller's run, any run-scoped data and the queue under the same lock.
fn send_paused_for_run(
    session_id: &str,
    session_states: &SessionStatesMap,
    expected_run: Option<u64>,
    make_command: impl FnOnce(&SessionStateUI) -> UICommand,
) -> Result<()> {
    let session_state = get_session_arc(session_id, session_states)?;
    let (ui_sender, command) = {
        let state = session_state.lock().unwrap();
        check_run(&state, expected_run)?;
        let command = make_command(&state);
        check_guest_command(&state, &command)?;
        if !matches!(state.status, SessionStatusUI::Paused) {
            return Err(Error::InvalidSessionState(
                "Session must be paused".to_string(),
            ));
        }
        let sender = state
            .ui_sender
            .as_ref()
            .ok_or_else(|| Error::InternalCommunication("Session UI sender not available".to_string()))?
            .clone();
        (sender, command)
    };

    ui_sender
        .send(command.into())
        .map_err(|e| Error::InternalCommunication(format!("Failed to send command: {}", e)))?;

    Ok(())
}

/// Get session state Arc by ID.
pub(crate) fn get_session_arc(
    session_id: &str,
    session_states: &SessionStatesMap,
) -> Result<Arc<Mutex<SessionStateUI>>> {
    let states = session_states.lock().unwrap();
    states
        .get(session_id)
        .cloned()
        .ok_or_else(|| Error::SessionNotFound(session_id.to_string()))
}

/// Marker type: session is not paused, caller should fall back to OOB.
pub(crate) struct RunningFallback;

/// Try sending a UICommand via the paused session channel.
/// Returns Err(RunningFallback) if the session is not paused.
pub(crate) fn try_send_paused_command(
    session_state: &Arc<Mutex<SessionStateUI>>,
    command: UICommand,
) -> std::result::Result<(), RunningFallback> {
    try_send_paused_locked(session_state.lock().unwrap(), command)
}

fn try_send_paused_locked(
    state: std::sync::MutexGuard<'_, SessionStateUI>,
    command: UICommand,
) -> std::result::Result<(), RunningFallback> {
    if !matches!(state.status, SessionStatusUI::Paused) {
        return Err(RunningFallback);
    }
    if let Some(sender) = state.ui_sender.as_ref() {
        let sender = sender.clone();
        drop(state);
        let _ = sender.send(command.into());
        Ok(())
    } else {
        Err(RunningFallback)
    }
}

/// True when the session exists but has no process (status `Stopped`). Metadata
/// edits on persisted config (breakpoints / patches / bookmarks) take a
/// state-only path in that case instead of failing in `oob_pid`.
pub(crate) fn is_stopped(session_state: &Arc<Mutex<SessionStateUI>>) -> bool {
    matches!(session_state.lock().unwrap().status, SessionStatusUI::Stopped)
}

pub(crate) struct OobClient {
    client: crate::session::types::DebugSession,
    _guest: Option<guest_lifecycle::GuestUse>,
    _desktop: Option<Arc<()>>,
}
impl std::ops::Deref for OobClient {
    type Target = crate::session::types::DebugSession;
    fn deref(&self) -> &Self::Target { &self.client }
}
impl std::ops::DerefMut for OobClient {
    fn deref_mut(&mut self) -> &mut Self::Target { &mut self.client }
}

/// Admission is a state-lock operation; opening the transport is blocking.
/// Keep those separate so a delayed worker cannot select a later run.
enum PinnedConnector {
    Tcp(String, Arc<()>),
    Guest(guest_lifecycle::GuestUse),
}

impl PinnedConnector {
    fn capture(state: &mut SessionStateUI) -> Result<Self> {
        if state.linux_guest.is_some() {
            state.guest_lifecycle.acquire().map(Self::Guest)
                .ok_or_else(|| Error::InvalidSessionState("Guest process unavailable".into()))
        } else {
            Ok(Self::Tcp(state.server_url.clone(), state.guest_lifecycle.desktop_use()?))
        }
    }

    /// Unlike a read, Pause/Terminate must never use an Open session's PID.
    fn for_event(state: &mut SessionStateUI) -> Result<Option<(Self, u32)>> {
        let Some(pid) = state.current_event.as_ref().map(|event| event.pid()) else { return Ok(None) };
        Ok(Some((Self::capture(state)?, pid)))
    }

    fn open(self, state: &Arc<Mutex<SessionStateUI>>) -> Result<OobClient> {
        let (client, guest, desktop) = match self {
            Self::Tcp(url, guard) => (SessionConnector::Tcp(url).oob(state)?, None, Some(guard)),
            Self::Guest(guard) => (SessionConnector::Guest(guard.run().clone()).oob(state)?, Some(guard), None),
        };
        Ok(OobClient { client, _guest: guest, _desktop: desktop })
    }
}

/// Create an OOB joybug-core client sharing the real session's state.
/// Returns (oob_client, pid).
pub(crate) fn create_oob_client(
    session_state: &Arc<Mutex<SessionStateUI>>,
) -> Result<(OobClient, u32)> {
    let (connector, pid) = {
        let mut state = session_state.lock().unwrap();
        let pid = target_pid(&state)?;
        (PinnedConnector::capture(&mut state)?, pid)
    };
    Ok((connector.open(session_state)?, pid))
}

/// One reused OOB connection for a session, pinned to the pid it was opened for.
pub(crate) struct OobConn {
    client: crate::session::types::DebugSession,
    pid: u32,
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum OobLane { Live, Scan, Snapshot, Symbols }

#[derive(Default)]
struct OobSlot {
    connection: Option<OobConn>,
    scan_lost: bool,
}

impl OobSlot {
    fn evict(&mut self, lane: OobLane) {
        self.connection = None;
        self.scan_lost |= lane == OobLane::Scan;
    }

    fn discard_closed(&mut self, lane: OobLane) -> Result<()> {
        if self.connection.as_ref().is_some_and(|c| c.client.stream.lock().unwrap().is_closed()) {
            self.evict(lane);
        }
        if self.scan_lost {
            return Err(Error::ConnectionFailed("Guest scan relay closed: its scanner state was lost. Restart the session to start over.".into()));
        }
        Ok(())
    }
}

type RunLanes = [Mutex<OobSlot>; 4];

/// Live inspection, stateful scans, image snapshots, and symbol-status polls
/// have independent connections. Never contend with a previous run's slot:
/// a scan can still be blocked on its old socket after Stop.
#[derive(Default)]
pub struct OobPool {
    runs: Mutex<std::collections::HashMap<String, (u64, Arc<RunLanes>)>>,
}

impl OobPool {
    // Called with the session locked: a retired caller can't evict the new run.
    fn lanes(&self, session_id: &str, run_id: u64) -> Arc<RunLanes> {
        let mut runs = self.runs.lock().unwrap();
        if let Some((id, lanes)) = runs.get(session_id) {
            if *id == run_id { return lanes.clone(); }
        }
        let lanes: Arc<RunLanes> = Arc::default();
        let retired = runs.insert(session_id.into(), (run_id, lanes.clone()));
        drop(runs);
        drop(retired);
        lanes
    }

    fn take(&self, session_id: &str) -> Option<(u64, Arc<RunLanes>)> {
        self.runs.lock().unwrap().remove(session_id)
    }

    /// Drop a session's pooled connections (call on stop/delete so the sockets and
    /// their server-side connections — including scanners and freezes — are released).
    pub(crate) fn remove(&self, session_id: &str) {
        drop(self.take(session_id));
    }
}

/// Resolve a session's OOB target pid: prefer the running/paused debug event's
/// pid; fall back to a non-invasive session's opened pid (which has no debug event).
pub(crate) fn oob_pid(session_arc: &Arc<Mutex<SessionStateUI>>) -> Result<u32> {
    target_pid(&session_arc.lock().unwrap())
}

fn target_pid(state: &SessionStateUI) -> Result<u32> {
    let pid = {
        // Fast-fail background polls that are still in flight when the session stops,
        // instead of slow-failing (~seconds) against the dying server and
        // serialising ahead of stop/delete on the command executor.
        if matches!(state.status, SessionStatusUI::Stopped) {
            return Err(Error::InvalidSessionState("Session is stopped".to_string()));
        }
        if state.linux_guest.is_some() && !state.guest_lifecycle.active() {
            return Err(Error::InvalidSessionState("Guest process unavailable".into()));
        }
        state
            .current_event
            .as_ref()
            .map(|ev| ev.pid())
            .or(state.open_pid)
            .unwrap_or(0)
    };
    if pid == 0 {
        return Err(Error::InvalidSessionState("No active process".to_string()));
    }
    Ok(pid)
}

/// Flatten the nested result of an OOB call — pool/connection error outside,
/// protocol error inside — into one string-error result for event emission.
pub(crate) fn flatten_oob<T, E: std::fmt::Display>(
    result: Result<std::result::Result<T, E>>,
) -> std::result::Result<T, String> {
    match result {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(e)) => Err(e.to_string()),
        Err(e) => Err(e.to_string()),
    }
}

/// Route a command through the paused session channel when possible; otherwise
/// (running without a pause, or a non-invasive `Open` session) run `fallback`
/// on the session's pooled live OOB client. Shared scaffolding for commands
/// that work identically on both paths and emit their results as events.
pub(crate) fn paused_or_oob(
    session_id: &str,
    session_states: &SessionStatesMap,
    pool: &OobPool,
    command: UICommand,
    fallback: impl FnOnce(&mut crate::session::types::DebugSession, u32),
) -> Result<()> {
    paused_or_oob_for_run(session_id, session_states, pool, None, command, fallback)
}

fn paused_or_oob_for_run(
    session_id: &str,
    session_states: &SessionStatesMap,
    pool: &OobPool,
    expected_run: Option<u64>,
    command: UICommand,
    fallback: impl FnOnce(&mut crate::session::types::DebugSession, u32),
) -> Result<()> {
    let session_arc = get_session_arc(session_id, session_states)?;
    let state = session_arc.lock().unwrap();
    check_run(&state, expected_run)?;
    check_guest_command(&state, &command)?;
    if try_send_paused_locked(state, command).is_err() {
        if guest_ipc::paused_ingress() {
            return Err(Error::InvalidSessionState("The guest is no longer paused".into()));
        }
        with_pooled_client(&session_arc, session_id, pool, OobLane::Live, expected_run, fallback)?;
    }
    Ok(())
}

/// Which route a persisted-config command took, for logging.
#[derive(Debug, Clone, Copy)]
pub(crate) enum Route {
    /// Sent over the paused session's own channel.
    Paused,
    /// Session is `Stopped`: applied to session state only.
    Offline,
    /// Running / non-invasive `Open`: applied over the pooled OOB client.
    Oob,
}

/// Route a persisted-config command (breakpoint / patch / bookmark) three ways:
/// the paused session channel when the target is paused, a state-only edit when
/// the session is `Stopped` (no process to touch), otherwise the pooled OOB
/// client. One decision point, so a new command can't reinvent the ordering.
pub(crate) fn paused_or_offline_or_oob(
    session_arc: &Arc<Mutex<SessionStateUI>>,
    session_id: &str,
    pool: &OobPool,
    command: UICommand,
    offline: impl FnOnce(),
    fallback: impl FnOnce(&mut crate::session::types::DebugSession, u32),
) -> Result<Route> {
    check_guest_command(&session_arc.lock().unwrap(), &command)?;
    if try_send_paused_command(session_arc, command).is_ok() {
        return Ok(Route::Paused);
    }
    if is_stopped(session_arc) {
        offline();
        return Ok(Route::Offline);
    }
    if session_arc.lock().unwrap().linux_guest.is_some() {
        return Err(Error::InvalidSessionState("Pause the guest before changing active breakpoints".into()));
    }
    with_oob_client(session_arc, session_id, pool, fallback)?;
    Ok(Route::Oob)
}

/// Guest slots belong to the run, not to its saved session or a reusable PID.
/// TCP sessions keep their existing liveness probe except on the stateful scan lane.
fn with_pooled_client<R>(
    session_arc: &Arc<Mutex<SessionStateUI>>,
    session_id: &str,
    pool: &OobPool,
    lane: OobLane,
    expected_run: Option<u64>,
    f: impl FnOnce(&mut crate::session::types::DebugSession, u32) -> R,
) -> Result<R> {
    // Acquire a use under the session lock. A retired guest gate rejects new
    // callers and the retiring worker drains earlier ones before completing.
    let mut span = crate::telemetry::span("app.oob_request");

    let (pid, run_id, guest, desktop) = {
        let mut state = session_arc.lock().unwrap();
        check_run(&state, expected_run)?;
        let run_id = state.activity.id();
        let pid = target_pid(&state)?;
        let guest = state.guest_lifecycle.acquire();
        let desktop = if guest.is_none() {
            Some((state.guest_lifecycle.desktop_use()?, pool.lanes(session_id, run_id)))
        } else { None };
        (pid, run_id, guest, desktop)
    };
    let slot = if let Some(user) = &guest {
        user.slot(lane)
    } else {
        &desktop.as_ref().unwrap().1[lane as usize]
    };
    let connect = || {
        let connector = match &guest {
            Some(user) => SessionConnector::Guest(user.run().clone()),
            None => {
                let state = session_arc.lock().unwrap();
                if state.activity.id() != run_id || target_pid(&state)? != pid {
                    return Err(Error::InvalidSessionState("Process changed".into()));
                }
                SessionConnector::Tcp(state.server_url.clone())
            }
        };
        let client = connector.oob(session_arc)?;
        if lane == OobLane::Scan && guest.is_none() {
            // The dedicated scan lane waits for its synchronous server worker:
            // a fixed read deadline would retire the badge and lose scanner
            // state while the remote worker is still running.
            client.set_read_timeout(None).map_err(|e| Error::ConnectionFailed(e.to_string()))?;
        }
        Ok(client)
    };
    let mut slot = slot.lock().unwrap();
    // A queued command on a retired lane must not start new work.
    if session_arc.lock().unwrap().activity.id() != run_id {
        return Err(Error::InvalidSessionState("Process changed".into()));
    }
    if guest.is_some() { slot.discard_closed(lane)?; }

    // (Re)connect if absent or the pid changed since the connection was opened.
    if !matches!(slot.connection.as_ref(), Some(c) if c.pid == pid) {
        let client = connect()?;
        slot.connection = Some(OobConn { client, pid });
        span.attr("connected", 1);
    }

    // Liveness probe: if the socket died (server/process gone), reconnect once.
    if lane != OobLane::Scan && guest.is_none() {
        let started = std::time::Instant::now();
        let conn = slot.connection.as_mut().unwrap();
        if conn.client.list_modules(pid).is_err() {
            conn.client = connect()?;
            span.attr("connected", 1);
        }
        span.attr_elapsed("probe_us", started);
    }

    let conn = slot.connection.as_mut().unwrap();
    let result = f(&mut conn.client, pid);
    // Never replay `f`: it may already have changed target or scanner state.
    if guest.is_some() { slot.discard_closed(lane)?; }
    Ok(result)
}

/// Run `f` with the reused **live** OOB client for `session_id`, (re)connecting when
/// the slot is empty, the pid changed (target restart), or the socket is dead. Used
/// for live polling and freeze registration without per-tick connection churn.
pub(crate) fn with_oob_client<R>(
    session_arc: &Arc<Mutex<SessionStateUI>>,
    session_id: &str,
    pool: &OobPool,
    f: impl FnOnce(&mut crate::session::types::DebugSession, u32) -> R,
) -> Result<R> {
    with_pooled_client(session_arc, session_id, pool, OobLane::Live, None, f)
}

/// Enter a pooled lane only for the process that accepted the job. The
/// caller captures `run_id` before scheduling any background work.
fn with_run_client<R>(
    session_arc: &Arc<Mutex<SessionStateUI>>,
    session_id: &str,
    pool: &OobPool,
    run_id: u64,
    lane: OobLane,
    f: impl FnOnce(&mut crate::session::types::DebugSession, u32) -> R,
) -> Result<R> {
    with_pooled_client(session_arc, session_id, pool, lane, Some(run_id), f)
}

/// Type and overlay queries can also be made without a captured process.
/// An explicit run is binding, even if admission to that run fails.
fn with_live_query<R>(
    session_id: &str,
    session_states: &SessionStatesMap,
    pool: &OobPool,
    run_id: Option<u64>,
    f: impl FnOnce(&mut crate::session::types::DebugSession, u32) -> R,
) -> Result<R> {
    let session = get_session_arc(session_id, session_states)?;
    match run_id {
        Some(id) => with_run_client(&session, session_id, pool, id, OobLane::Live, f),
        None => with_oob_client(&session, session_id, pool, f),
    }
}

/// Run `f` with the reused **snapshot** OOB client for `session_id` — the
/// connection of the background snapshot jobs. `f` may take seconds.
pub(crate) fn with_oob_snapshot_client<R>(
    session_arc: &Arc<Mutex<SessionStateUI>>,
    session_id: &str,
    pool: &OobPool,
    f: impl FnOnce(&mut crate::session::types::DebugSession, u32) -> R,
) -> Result<R> {
    with_pooled_client(session_arc, session_id, pool, OobLane::Snapshot, None, f)
}

/// Target architecture of a session (see [`SessionStateUI::target_arch`]).
pub(crate) fn get_session_arch(
    session_state: &Arc<Mutex<SessionStateUI>>,
) -> joybug_core::interfaces::Architecture {
    session_state.lock().unwrap().target_arch()
}
