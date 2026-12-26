//! One owner for the whole attempt, including staging and the final cleanup.
//! All transitions happen under the session mutex. Provider I/O and waits never do.
use super::{OobSlot, OobLane, SessionConnector};
use crate::error::{Error, Result};
use crate::linux_guest::GuestRun;
use crate::session::{emit_session_event, run_debug_session, types::DebugSession, UICommand};
use crate::state::{SessionStateUI, SessionStatesMap, SessionStatusUI};
use std::sync::{Arc, Condvar, Mutex, Once};
use std::thread;
use tauri::{AppHandle, Manager};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Phase {
    Provisioning,
    Active,
    // Written before OOB eviction. All finishers see the same terminal intent,
    // even when the debug loop returns in the middle of a concurrent Stop.
    Retiring { terminate: Option<u32>, user_stop: bool },
}

impl Phase {
    fn activate(&mut self) -> bool {
        if *self != Self::Provisioning { return false; }
        *self = Self::Active;
        true
    }

    fn retire(&mut self, target: Option<u32>, user_stop: bool) -> Option<u32> {
        let (terminate, user_stop) = match *self {
            Self::Retiring { terminate, user_stop: previous } => (terminate, previous || user_stop),
            _ => (target, user_stop),
        };
        *self = Self::Retiring { terminate, user_stop };
        terminate
    }
}

#[derive(Default)]
pub(crate) struct GuestLifecycle {
    current: Option<(Arc<Attempt>, Phase)>,
    // A queued Start/Restart owns this token until a later Stop/Edit/Delete.
    pending: Option<uuid::Uuid>,
    // Desktop workers outlive Stopped (a loop unwinding, a queued restart,
    // Sandbox provisioning, an ETW watcher). An edit must not cross them.
    desktop: Option<Arc<()>>,
    conversion: std::sync::Weak<()>,
    deleted: bool,
}

impl GuestLifecycle {
    pub(crate) fn desktop_use(&mut self) -> Result<Arc<()>> {
        if self.conversion.strong_count() != 0 { return Err(Error::InvalidSessionState("Session mode is changing".into())); }
        Ok(self.desktop.get_or_insert_with(Default::default).clone())
    }

    pub(super) fn begin_conversion(&mut self) -> Result<Arc<()>> {
        if self.conversion.strong_count() != 0 || self.desktop.as_ref().is_some_and(|uses| Arc::strong_count(uses) > 1) {
            return Err(Error::InvalidSessionState("Wait for the desktop session to finish before converting it".into()));
        }
        let ticket = Arc::new(());
        self.conversion = Arc::downgrade(&ticket);
        Ok(ticket)
    }

    pub(super) fn owns_conversion(&self, ticket: Option<&Arc<()>>) -> bool {
        match (self.conversion.upgrade(), ticket) {
            (None, None) => true,
            (Some(current), Some(ticket)) => Arc::ptr_eq(&current, ticket),
            _ => false,
        }
    }
    fn reserve(&mut self, selector: crate::state::LinuxGuest) -> Result<Arc<Attempt>> {
        if self.deleted || self.busy() {
            return Err(Error::InvalidSessionState("Guest launch already in progress or deleted".into()));
        }
        let attempt = Arc::new(Attempt {
            run: GuestRun::new(selector).map_err(Error::InvalidParameter)?,
            control: Mutex::default(), cleanup: Once::new(), progress: Mutex::default(),
            lanes: Default::default(), wake: Condvar::new(), owner_error: Mutex::default(),
        });
        self.current = Some((attempt.clone(), Phase::Provisioning));
        Ok(attempt)
    }
    pub(super) fn busy(&self) -> bool { self.current.is_some() }
    pub(crate) fn deleted(&self) -> bool { self.deleted }
    pub(super) fn mark_deleted(&mut self) { self.deleted = true; }
    pub(super) fn cancel_pending_start(&mut self) { self.pending = None; }
    pub(super) fn active(&self) -> bool { matches!(self.current, Some((_, Phase::Active))) }
    /// Called under the session lock only after a Detach ACK or ProcessDetached
    /// event. A relay may have observed EOF immediately after delivering it.
    pub(crate) fn acknowledge_detach(&self) {
        if let Some((attempt, Phase::Active)) = &self.current {
            attempt.owner_error.lock().unwrap().take();
        }
    }
    pub(super) fn acquire(&self) -> Option<GuestUse> {
        let (attempt, Phase::Active) = self.current.as_ref()? else { return None };
        attempt.progress.lock().unwrap().users += 1;
        Some(GuestUse(attempt.clone()))
    }
    pub(crate) fn active_run(&self) -> Option<Arc<GuestRun>> {
        match &self.current {
            Some((attempt, Phase::Active)) => Some(attempt.run.clone()),
            _ => None,
        }
    }
    fn phase(&mut self, owner: &Arc<Attempt>) -> Option<&mut Phase> {
        self.current.as_mut().filter(|(a, _)| Arc::ptr_eq(a, owner)).map(|(_, phase)| phase)
    }
    pub(super) fn schedule(&mut self) -> uuid::Uuid {
        let ticket = uuid::Uuid::new_v4();
        self.pending = Some(ticket);
        ticket
    }
    pub(super) fn consume(&mut self, ticket: uuid::Uuid) -> bool {
        if self.deleted || self.pending != Some(ticket) { return false; }
        self.cancel_pending_start();
        true
    }
}

/// In-flight non-primary work can update the shared session after its socket
/// read returns. Wait for its caller to finish, not just for the relay to die.
pub(super) struct GuestUse(Arc<Attempt>);
impl GuestUse {
    pub(super) fn run(&self) -> &Arc<GuestRun> { &self.0.run }
    pub(super) fn slot(&self, lane: OobLane) -> &Mutex<OobSlot> {
        &self.0.lanes[lane as usize]
    }
}
impl Drop for GuestUse {
    fn drop(&mut self) {
        let mut state = self.0.progress.lock().unwrap();
        state.users -= 1;
        if state.users == 0 { self.0.wake.notify_all(); }
    }
}

#[derive(Default)]
struct Progress {
    users: usize,
    finished: bool,
}

struct Attempt {
    run: Arc<GuestRun>,
    // Kept separate from the public connector. Stop can still terminate through
    // this lane after ingress has been revoked and before lease EOF.
    control: Mutex<Option<DebugSession>>,
    // No managed slot is looked up by session ID. The owning generation's
    // slots (and its server-side scanner state) are unreachable after retirement.
    lanes: super::RunLanes,
    cleanup: Once,
    progress: Mutex<Progress>,
    wake: Condvar,
    owner_error: Mutex<Option<String>>,
}

impl Attempt {
    fn close(&self, pid: Option<u32>) {
        self.cleanup.call_once(|| {
            let control = self.control.lock().unwrap().take();
            if let (Some(mut client), Some(pid)) = (control, pid) {
                if let Err(e) = client.terminate_process(pid) {
                    tracing::warn!(%e, pid, "Guest termination not acknowledged; ending the owner lease");
                }
            }
            self.run.cancel();
            for slot in &self.lanes {
                let conn = slot.lock().unwrap().connection.take();
                drop(conn);
            }
            self.run.shutdown();
            drop(self.wake.wait_while(self.progress.lock().unwrap(), |p| p.users != 0).unwrap());
        });
    }

    fn wait(&self) {
        drop(self.wake.wait_while(self.progress.lock().unwrap(), |p| !p.finished).unwrap());
    }
}

type Session = Arc<Mutex<SessionStateUI>>;

pub(super) fn start(session: &Session, app: &AppHandle) -> Result<bool> {
    request_start(session, app, None)
}

fn request_start(session: &Session, app: &AppHandle, ticket: Option<uuid::Uuid>) -> Result<bool> {
    let attempt = {
        let mut state = session.lock().unwrap();
        if let Some(ticket) = ticket {
            if !state.guest_lifecycle.consume(ticket) { return Ok(true); }
        }
        if state.linux_guest.is_none() { return Ok(false); }
        if state.guest_lifecycle.deleted() { return Err(Error::InvalidSessionState("Session was deleted".into())); }
        if state.guest_lifecycle.pending.is_some() {
            return Err(Error::InvalidSessionState("Guest launch already scheduled".into()));
        }
        if let Some((old, Phase::Retiring { .. })) = &state.guest_lifecycle.current {
            let old = old.clone();
            let ticket = state.guest_lifecycle.schedule();
            let session = session.clone();
            let app = app.clone();
            thread::spawn(move || { old.wait(); start_scheduled(&session, &app, ticket); });
            return Ok(true);
        }
        let selector = state.linux_guest.as_ref().unwrap().clone();
        let attempt = state.guest_lifecycle.reserve(selector)?;
        state.reset();
        state.activity = crate::activity::ActivityRun::new(&state.id, Some(app.clone()));
        state.status = SessionStatusUI::Provisioning;
        attempt
    };
    emit_session_event(session, app);
    let worker_state = session.clone();
    let worker_app = app.clone();
    let worker_attempt = attempt.clone();
    if let Err(e) = thread::Builder::new().name("linux-guest".into()).spawn(move || guest_worker(worker_state, worker_app, worker_attempt)) {
        attempt.cleanup.call_once(|| {}); // No worker ran; no provider resource exists.
        complete(session, app, &attempt, Err(Error::InternalCommunication(format!("Could not start guest worker: {e}"))));
    }
    Ok(true)
}

fn start_scheduled(session: &Session, app: &AppHandle, ticket: uuid::Uuid) {
    if let Err(e) = request_start(session, app, Some(ticket)) {
        crate::ui_logger::toast_error(app, &format!("Guest restart failed: {e}"));
    }
}

pub(super) fn wake_on_disconnect(session: &Session, run: &Arc<GuestRun>) -> impl FnOnce(String) + Send + 'static {
    let session = Arc::downgrade(session);
    let run = Arc::downgrade(run);
    move |message| {
        let (Some(session), Some(run)) = (session.upgrade(), run.upgrade()) else { return };
        let state = session.lock().unwrap();
        if let Some((attempt, Phase::Active | Phase::Provisioning)) = &state.guest_lifecycle.current {
            if !Arc::ptr_eq(&attempt.run, &run) || matches!(state.status, SessionStatusUI::Stopped | SessionStatusUI::Error(_)) { return; }
            attempt.owner_error.lock().unwrap().get_or_insert(message);
            // A paused debugger waits for a UI command, not a transport read.
            if let Some(sender) = &state.ui_sender { let _ = sender.send(UICommand::Stop.into()); }
        }
    }
}

fn guest_worker(session: Session, app: AppHandle, attempt: Arc<Attempt>) {
    attempt.run.on_owner_exit(wake_on_disconnect(&session, &attempt.run));
    let result = (|| {
        attempt.run.provision().map_err(Error::ConnectionFailed)?;
        let control = SessionConnector::Guest(attempt.run.clone()).oob(&session)?;
        {
            let mut state = session.lock().unwrap();
            if !state.guest_lifecycle.phase(&attempt).is_some_and(Phase::activate) { return Ok(()); }
            *attempt.control.lock().unwrap() = Some(control);
        }
        run_debug_session(session.clone(), Some(app.clone()))
    })();
    complete(&session, &app, &attempt, result);
}

fn complete(session: &Session, app: &AppHandle, attempt: &Arc<Attempt>, result: Result<()>) {
    let (id, terminate) = {
        let mut state = session.lock().unwrap();
        let pid = state.current_event.as_ref().map(|ev| ev.pid());
        let phase = state.guest_lifecycle.phase(attempt).expect("attempt retained through cleanup");
        let terminate = phase.retire(if result.is_err() { pid } else { None }, false);
        state.clear_runtime_caches();
        (state.id.clone(), terminate)
    };
    attempt.close(terminate);
    let mut state = session.lock().unwrap();
    let explicit_stop = matches!(state.guest_lifecycle.phase(attempt), Some(Phase::Retiring { user_stop: true, .. }));
    let error = if explicit_stop { None } else {
        result.err().map(|e| e.to_string()).or_else(|| attempt.owner_error.lock().unwrap().take()).or_else(|| match &state.status {
            SessionStatusUI::Error(msg) => Some(msg.clone()), _ => None,
        })
    };
    state.reset();
    state.status = error.as_ref().map(|e| SessionStatusUI::Error(e.clone())).unwrap_or(SessionStatusUI::Stopped);
    state.debug_result = Some(error.clone().map_or(Ok(()), Err));
    drop(state);
    if let Some(error) = error {
        crate::ui_logger::log_error(app, &error, Some(id));
        crate::ui_logger::toast_error(app, &error);
    }
    // Retain the slot through the last event. Neither deletion nor a later
    // generation can pass the completion barrier and see an old final write.
    emit_session_event(session, app);
    session.lock().unwrap().guest_lifecycle.current = None;
    attempt.progress.lock().unwrap().finished = true;
    attempt.wake.notify_all();
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Stop { User, Terminate, Restart, Delete }

pub(super) struct Retired {
    attempt: Arc<Attempt>,
    terminate: Option<u32>,
}

impl Retired {
    pub(super) fn finish(self) {
        self.attempt.close(self.terminate);
        self.attempt.wait();
    }
}

fn revoke(session: &Session, action: Stop) -> Option<(Option<Retired>, Option<uuid::Uuid>)> {
    revoke_locked(&mut session.lock().unwrap(), action)
}

fn revoke_locked(state: &mut SessionStateUI, action: Stop) -> Option<(Option<Retired>, Option<uuid::Uuid>)> {
    state.linux_guest.as_ref()?;
    state.guest_lifecycle.cancel_pending_start();
    if action == Stop::Delete { state.guest_lifecycle.mark_deleted(); }
    let ticket = (action == Stop::Restart && !state.guest_lifecycle.deleted).then(|| state.guest_lifecycle.schedule());
    let pid = state.current_event.as_ref().map(|ev| ev.pid());
    let work = state.guest_lifecycle.current.as_mut().map(|(attempt, phase)| Retired {
        attempt: attempt.clone(), terminate: phase.retire(pid, true),
    });
    if let Some(sender) = state.ui_sender.take() { let _ = sender.send(UICommand::Stop.into()); }
    state.status = SessionStatusUI::Stopped;
    state.clear_runtime_caches();
    Some((work, ticket))
}

/// User Stop/Restart return promptly. Delete waits for the *same* attempt's
/// worker, so stale primary callbacks cannot follow session removal.
pub(super) fn stop(session: &Session, app: &AppHandle, action: Stop) -> bool {
    let Some((work, ticket)) = revoke(session, action) else { return false };
    if action != Stop::Delete { emit_session_event(session, app); }
    if work.is_none() && ticket.is_none() { return true; }
    let session = session.clone();
    let app = app.clone();
    let finish = move || {
        if let Some(work) = work { work.finish(); }
        if let Some(ticket) = ticket { start_scheduled(&session, &app, ticket); }
    };
    if action == Stop::Delete { finish(); } else { thread::spawn(finish); }
    true
}

pub(super) fn terminate_on_ingress(state: &mut SessionStateUI) -> Option<Retired> {
    revoke_locked(state, Stop::Terminate).expect("admitted managed terminate").0
}

pub(crate) fn shutdown_guest_sessions(app: &AppHandle) {
    // Revoke *all* starts before waiting for the first teardown. Run provider
    // I/O on blocking threads, never re-enter Tokio through an app-exit callback.
    let work: Vec<_> = app.state::<SessionStatesMap>().lock().unwrap().values()
        .filter_map(|session| revoke(session, Stop::Delete)?.0).collect();
    thread::scope(|scope| {
        for retired in work { scope.spawn(move || retired.finish()); }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn staging_session() -> Session {
        let selector = crate::state::LinuxGuest::Wsl { distribution: "unregistered-test".into() };
        let mut state = SessionStateUI::new(crate::state::SessionInit {
            id: "unit-test".into(), name: "staging".into(), server_url: String::new(),
            launch_command: "/bin/true".into(), working_directory: None, environment: None,
            is_local_run: false, attach_pid: None, non_invasive: false, jit_event_handle: None,
            sandbox: None, etw: None, linux_guest: Some(selector.clone()),
        });
        state.guest_lifecycle.reserve(selector).unwrap();
        state.status = SessionStatusUI::Provisioning;
        Arc::new(Mutex::new(state))
    }

    #[test]
    fn conversion_cannot_cross_an_old_worker_or_conflicting_edit() {
        let mut lifecycle = GuestLifecycle::default();
        let worker = lifecycle.desktop_use().unwrap();
        let restart = lifecycle.desktop_use().unwrap();
        drop(worker);
        assert!(lifecycle.begin_conversion().is_err());
        drop(restart);
        let ticket = lifecycle.begin_conversion().unwrap();
        assert!(lifecycle.desktop_use().is_err());
        assert!(lifecycle.begin_conversion().is_err());
        assert!(lifecycle.owns_conversion(Some(&ticket)));
        assert!(!lifecycle.owns_conversion(None));
        drop(ticket);
        assert!(lifecycle.owns_conversion(None));
        assert!(lifecycle.desktop_use().is_ok());
    }

    #[test]
    fn terminating_a_paused_target_retires_it_and_wakes_the_debugger() {
        let session = staging_session();
        let mut state = session.lock().unwrap();
        state.guest_lifecycle.current.as_mut().unwrap().1.activate();
        state.current_event = Some(joybug_core::protocol::DebugEvent::InitialBreakpoint { pid: 51, tid: 51, address: 4, native_exception: false });
        state.status = SessionStatusUI::Paused;
        let receiver = state.ui_receiver.take().unwrap();
        let retired = terminate_on_ingress(&mut state).expect("missing attempt");
        assert_eq!(retired.terminate, Some(51));
        assert!(state.guest_lifecycle.active_run().is_none());
        assert!(matches!(receiver.try_recv().unwrap().command, UICommand::Stop));
        assert!(!state.guest_lifecycle.deleted());
    }

    #[test]
    fn closed_lanes_release_their_client_but_cannot_resume_old_scans() {
        use joybug_core::framed_json_stream::FramedJsonStream;
        let server = crate::session::LocalServer::start().unwrap();
        for lane in [OobLane::Live, OobLane::Snapshot, OobLane::Scan, OobLane::Symbols] {
            let socket = std::net::TcpStream::connect(server.address()).unwrap();
            let control = socket.try_clone().unwrap();
            let mut client = DebugSession::from_stream(staging_session(), FramedJsonStream::new(socket)).unwrap();
            control.shutdown(std::net::Shutdown::Both).unwrap();
            assert!(client.list_modules(1).is_err());
            let mut slot = OobSlot { connection: Some(super::super::OobConn { client, pid: 1 }), scan_lost: false };
            assert_eq!(slot.discard_closed(lane).is_err(), lane == OobLane::Scan);
            assert!(slot.connection.is_none());
            assert_eq!(slot.discard_closed(lane).is_err(), lane == OobLane::Scan);
        }
    }

    #[test]
    fn stop_and_delete_during_staging_retire_the_reserved_attempt() {
        for reason in [Stop::User, Stop::Delete] {
            let session = staging_session();
            let (Some(work), None) = revoke(&session, reason).unwrap() else { panic!("missing staging attempt") };
            let mut state = session.lock().unwrap();
            assert!(matches!(state.status, SessionStatusUI::Stopped));
            assert!(!state.guest_lifecycle.phase(&work.attempt).unwrap().activate());
            assert_eq!(state.guest_lifecycle.deleted(), reason == Stop::Delete);
            assert!(state.ui_sender.is_none());
        }
    }

    #[test]
    fn late_transport_callback_cannot_wake_newer_generation() {
        let session = staging_session();
        let mut state = session.lock().unwrap();
        let (previous, _) = state.guest_lifecycle.current.take().unwrap();
        let wake_old = wake_on_disconnect(&session, &previous.run);
        let selector = state.linux_guest.clone().unwrap();
        let active = state.guest_lifecycle.reserve(selector).unwrap();
        assert!(state.guest_lifecycle.phase(&active).unwrap().activate());
        state.status = SessionStatusUI::Paused;
        let receiver = state.ui_receiver.take().unwrap();
        drop(state);
        wake_old("old relay exited".into());
        assert!(receiver.try_recv().is_err());

        wake_on_disconnect(&session, &active.run)("primary exited".into());
        assert!(matches!(receiver.try_recv().unwrap().command, UICommand::Stop));
        assert_eq!(active.owner_error.lock().unwrap().as_deref(), Some("primary exited"));
        assert!(previous.owner_error.lock().unwrap().is_none());
    }

    #[test]
    fn confirmed_detach_takes_precedence_over_eof_after_the_final_frame() {
        let session = staging_session();
        let mut state = session.lock().unwrap();
        let (attempt, phase) = state.guest_lifecycle.current.as_mut().unwrap();
        assert!(phase.activate());
        let attempt = attempt.clone();
        state.status = SessionStatusUI::Running;
        drop(state);

        wake_on_disconnect(&session, &attempt.run)("relay closed".into());
        assert!(attempt.owner_error.lock().unwrap().is_some());
        let mut state = session.lock().unwrap();
        state.guest_lifecycle.acknowledge_detach();
        state.status = SessionStatusUI::Stopped;
        drop(state);
        wake_on_disconnect(&session, &attempt.run)("owner closed".into());
        assert!(attempt.owner_error.lock().unwrap().is_none());
    }

    #[test]
    fn queued_pause_pins_its_original_guest_and_event_pid() {
        use super::super::PinnedConnector;
        let session = staging_session();
        let mut state = session.lock().unwrap();
        let (attempt, phase) = state.guest_lifecycle.current.as_mut().unwrap();
        assert!(phase.activate());
        let original = attempt.clone();
        state.status = SessionStatusUI::Running;
        state.current_event = Some(joybug_core::protocol::DebugEvent::InitialBreakpoint { pid: 21, tid: 22, address: 0, native_exception: false });
        let (target, pid) = PinnedConnector::for_event(&mut state).unwrap().unwrap();
        drop(state);

        // While the blocking task is queued, Stop revokes ingress. Restart
        // must wait for the very same use guard that the queued task owns.
        let (Some(retired), _) = revoke(&session, Stop::Restart).unwrap() else { panic!("missing attempt") };
        assert!(Arc::ptr_eq(&original, &retired.attempt));
        let mut state = session.lock().unwrap();
        state.current_event = Some(joybug_core::protocol::DebugEvent::InitialBreakpoint { pid: 31, tid: 32, address: 0, native_exception: false });
        assert!(PinnedConnector::for_event(&mut state).is_err());
        assert_eq!(original.progress.lock().unwrap().users, 1);
        let PinnedConnector::Guest(guard) = target else { panic!("guest control captured a desktop endpoint") };
        assert!(Arc::ptr_eq(guard.run(), &original.run));
        assert_eq!(pid, 21);
        drop(guard);
        assert_eq!(original.progress.lock().unwrap().users, 0);
    }

    #[test]
    fn queued_desktop_pause_keeps_its_endpoint_and_blocks_mode_conversion() {
        use super::super::PinnedConnector;
        let session = staging_session();
        let mut state = session.lock().unwrap();
        state.linux_guest = None;
        state.guest_lifecycle = GuestLifecycle::default();
        state.open_pid = Some(20);
        assert!(PinnedConnector::for_event(&mut state).unwrap().is_none());
        state.status = SessionStatusUI::Running;
        state.server_url = "127.0.0.1:40001".into();
        state.current_event = Some(joybug_core::protocol::DebugEvent::InitialBreakpoint { pid: 21, tid: 21, address: 0, native_exception: false });
        let (target, pid) = PinnedConnector::for_event(&mut state).unwrap().unwrap();
        state.server_url = "127.0.0.1:40002".into();
        state.current_event = None;
        assert!(state.guest_lifecycle.begin_conversion().is_err());
        let PinnedConnector::Tcp(url, guard) = target else { panic!("desktop control captured a guest endpoint") };
        assert_eq!((url.as_str(), pid), ("127.0.0.1:40001", 21));
        drop(guard);
        assert!(state.guest_lifecycle.begin_conversion().is_ok());
    }

    #[test]
    fn managed_commands_do_not_fall_back_to_tcp_or_accept_target_mutations() {
        let session = staging_session();
        let mut state = session.lock().unwrap();
        assert!(SessionConnector::for_state(&state).is_err());
        assert!(super::super::target_pid(&state).is_err());
        for command in [
            UICommand::WriteMemory { address: 10, data: vec![1], reply: tokio::sync::mpsc::channel(1).0 },
            UICommand::SetRegister { register_name: "rip".into(), value: 10 },
            UICommand::ToggleBookmarkLock { id: "cell".into(), locked: true },
            UICommand::ToggleBreakpoint { address: 10, single_shot: true },
            UICommand::SelectThread { tid: 24 },
        ] {
            assert!(super::super::check_guest_command(&state, &command).is_err());
            let selector = state.linux_guest.take();
            assert!(super::super::check_guest_command(&state, &command).is_ok());
            state.linux_guest = selector;
        }
        assert!(super::super::check_guest_command(&state, &UICommand::StepIn).is_ok());
    }

    #[test]
    fn reservation_and_lane_ownership_are_per_attempt() {
        // Reserving allocates the per-run IDs; it must never execute WSL or
        // otherwise probe this deliberately unregistered selector.
        let selector = crate::state::LinuxGuest::Wsl { distribution: "unit-test-selector".into() };
        let mut life = GuestLifecycle::default();
        let a = life.reserve(selector.clone()).unwrap();
        assert!(life.reserve(selector.clone()).is_err());
        assert!(life.acquire().is_none());
        assert!(life.phase(&a).unwrap().activate());
        let user = life.acquire().unwrap();
        assert_eq!(a.progress.lock().unwrap().users, 1);
        assert!(std::ptr::eq(user.slot(OobLane::Live), &a.lanes[OobLane::Live as usize]));
        life.phase(&a).unwrap().retire(Some(12), true);
        assert!(life.acquire().is_none());
        assert!(life.active_run().is_none());
        assert!(life.reserve(selector.clone()).is_err());
        drop(user);
        assert_eq!(a.progress.lock().unwrap().users, 0);

        let mut independent = GuestLifecycle::default();
        let b = independent.reserve(selector).unwrap();
        assert_ne!(a.run.id(), b.run.id());
        assert!(life.phase(&b).is_none());
        assert!(!std::ptr::eq(&a.lanes[0], &b.lanes[0]));
        assert!(independent.phase(&b).unwrap().activate());
    }

    #[test]
    fn stop_during_staging_prevents_late_publication() {
        let mut phase = Phase::Provisioning;
        assert_eq!(phase.retire(None, true), None);
        assert!(!phase.activate());
        assert_eq!(phase.retire(Some(22), false), None);
    }

    #[test]
    fn stop_retains_target_for_a_simultaneous_loop_completion() {
        let mut phase = Phase::Provisioning;
        assert!(phase.activate());
        assert!(!phase.activate());
        assert_eq!(phase.retire(Some(47), true), Some(47));
        assert_eq!(phase.retire(None, false), Some(47));
        assert!(matches!(phase, Phase::Retiring { user_stop: true, .. }));
    }

    #[test]
    fn superseded_restart_cannot_consume_later_start() {
        let mut life = GuestLifecycle::default();
        let restart = life.schedule();
        life.cancel_pending_start();
        assert!(!life.consume(restart));
        let start = life.schedule();
        assert!(!life.consume(restart));
        assert!(life.consume(start));
        assert!(!life.consume(start));
        let restart = life.schedule();
        life.deleted = true;
        assert!(!life.consume(restart));
    }
}
