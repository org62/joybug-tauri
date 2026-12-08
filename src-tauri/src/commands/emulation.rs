use std::sync::{Arc, Mutex, Weak};

use joybug_core::protocol::EmulationTicket;
use tauri::{AppHandle, Emitter, State};
use tracing::{error, info};

use crate::activity::{ActivityGuard, ActivityKind};
use crate::error::{Error, Result};
use crate::session::UICommand;
use crate::state::{SessionStateUI, SessionStatesMap, SessionStatusUI};
use super::PinnedConnector;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase { Queued, Running, Stopped, Terminal }

struct Work {
    phase: Phase,
    request_id: String,
    activity: Option<ActivityGuard>,
    // Captured before enqueue, never looked up against a replacement process.
    control: Option<PinnedConnector>,
    ticket: Option<EmulationTicket>,
}

impl Work {
    fn cancel(&mut self, cancelled: &mut impl FnMut(String)) -> Option<(PinnedConnector, EmulationTicket)> {
        match self.phase {
            Phase::Queued => { self.activity.take(); }
            Phase::Running => { self.activity.as_ref().unwrap().stopping(); }
            Phase::Stopped | Phase::Terminal => return None,
        }
        self.phase = Phase::Stopped;
        cancelled(std::mem::take(&mut self.request_id));
        self.control.take().zip(self.ticket.take())
    }
}

/// The command/worker owns the strong reference, including across a restart.
/// The pause keeps only enough authority to revoke its still-live commands.
#[derive(Default)]
pub(crate) struct EmulationPause {
    pub(crate) id: u64,
    pub(crate) stopped: bool,
    probes: Vec<Weak<Mutex<Work>>>,
}

impl EmulationPause {
    pub(crate) fn advance(&mut self) {
        self.end();
        self.id += 1;
        self.stopped = false;
    }

    /// Local retirement on resume or process teardown. Process-wide native
    /// cancellation belongs to teardown; a resume has no worker executing.
    pub(crate) fn end(&mut self) { let _ = self.stop(|_| {}); }

    fn stop(&mut self, mut cancelled: impl FnMut(String)) -> Option<(PinnedConnector, EmulationTicket)> {
        self.stopped = true;
        let mut executing = None;
        // Only one command executes on the paused loop. Queued guards retire
        // immediately, not when the loop eventually dequeues each command.
        for work in self.probes.drain(..).filter_map(|weak| weak.upgrade()) {
            let control = work.lock().unwrap().cancel(&mut cancelled);
            if let Some(control) = control {
                executing = Some(control);
            }
        }
        executing
    }
}

#[derive(Clone)]
pub struct EmulationProbe {
    pub(crate) run_id: u64,
    pub(crate) pause_id: u64,
    work: Arc<Mutex<Work>>,
}

impl std::fmt::Debug for EmulationProbe {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EmulationProbe").field("run", &self.run_id).field("pause", &self.pause_id).finish()
    }
}

impl EmulationProbe {
    fn admit(state: &mut SessionStateUI, run_id: u64, pause_id: u64, request_id: String) -> Result<Option<Self>> {
        if !at_pause(state, run_id, pause_id) || state.emulations.stopped { return Ok(None); }
        let control = PinnedConnector::capture(state)?;
        let work = Arc::new(Mutex::new(Work {
            phase: Phase::Queued,
            request_id,
            activity: Some(state.activity.begin_queued(ActivityKind::Emulation)),
            control: Some(control), ticket: None,
        }));
        state.emulations.probes.retain(|weak| weak.strong_count() != 0);
        state.emulations.probes.push(Arc::downgrade(&work));
        Ok(Some(Self { run_id, pause_id, work }))
    }

    pub(crate) fn belongs_to(&self, state: &SessionStateUI) -> bool {
        at_pause(state, self.run_id, self.pause_id)
    }

    pub(crate) fn start(&self, state: &SessionStateUI) -> bool {
        if !self.belongs_to(state) { return false; }
        let mut work = self.work.lock().unwrap();
        if work.phase != Phase::Queued { return false; }
        work.phase = Phase::Running;
        work.activity.as_ref().unwrap().running();
        true
    }

    pub(crate) fn publish_ticket(&self, ticket: EmulationTicket) -> bool {
        let mut work = self.work.lock().unwrap();
        if work.phase != Phase::Running { return false; }
        work.ticket = Some(ticket);
        true
    }

    pub(crate) fn native_finished(&self) { self.work.lock().unwrap().ticket = None; }
    pub(crate) fn active(&self) -> bool { self.work.lock().unwrap().phase == Phase::Running }

    /// Check between RPCs: a request already in the OS may finish, but must
    /// not launch the next disassembly in a long enrichment pass.
    pub(crate) fn enrichment_steps<'a>(&'a self, addresses: &'a [u64]) -> impl Iterator<Item = u64> + 'a {
        addresses.iter().copied().take_while(move |_| self.active())
    }

    /// Exactly one of Stop and publication wins. Do not hold this lock while
    /// serializing a large result. The activity guard lives through emission.
    pub(crate) fn claim_terminal(&self) -> Option<String> {
        let mut work = self.work.lock().unwrap();
        if work.phase != Phase::Running { return None; }
        work.phase = Phase::Terminal;
        Some(std::mem::take(&mut work.request_id))
    }
}

fn at_pause(state: &SessionStateUI, run_id: u64, pause_id: u64) -> bool {
    matches!(state.status, SessionStatusUI::Paused)
        && state.activity.id() == run_id && state.emulations.id == pause_id
}

pub(crate) fn emit_probe_end(
    app: &AppHandle, session_id: &str, run_id: u64, pause_id: u64, request_id: &str, error: Option<&str>,
) {
    #[derive(serde::Serialize)]
    struct Terminal<'a> {
        session_id: &'a str, run_id: u64, pause_id: u64, request_id: &'a str, error: Option<&'a str>,
    }
    let event = if error.is_some() { "emulation-error" } else { "emulation-cancelled" };
    if let Err(e) = app.emit(event, &Terminal { session_id, run_id, pause_id, request_id, error }) {
        error!("Failed to emit {event}: {e}");
    }
}

#[tauri::command]
pub fn request_emulation(
    session_id: String,
    run_id: u64,
    pause_id: u64,
    max_instructions: usize,
    mode: String,
    exit_address: Option<u64>,
    request_id: String,
    memory_reads: Option<Vec<(u64, usize)>>,
    session_states: State<'_, SessionStatesMap>,
) -> Result<bool> {
    let emulation_mode: joybug_core::protocol_io::EmulationMode = mode.parse().map_err(Error::InvalidParameter)?;

    let exit_condition = exit_address.map(joybug_core::protocol_io::TraceExitCondition::ReachAddress);

    let session = super::get_session_arc(&session_id, &session_states)?;
    let mut state = session.lock().unwrap();
    let Some(probe) = EmulationProbe::admit(&mut state, run_id, pause_id, request_id)? else { return Ok(false) };
    let command = UICommand::Emulate {
        probe, max_instructions, mode: emulation_mode, exit_condition,
        memory_reads: memory_reads.unwrap_or_default(),
    };
    state.ui_sender.as_ref()
        .ok_or_else(|| Error::InternalCommunication("Session UI sender not available".into()))?
        .send(command.into())
        .map_err(|e| Error::InternalCommunication(e.to_string()))?;
    Ok(true)
}

#[tauri::command]
pub async fn stop_emulation(
    session_id: String, run_id: u64, pause_id: u64,
    session_states: State<'_, SessionStatesMap>, app: AppHandle,
) -> Result<()> {
    let session = super::get_session_arc(&session_id, &session_states)?;
    let mut cancelled = Vec::new();
    let control = {
        let mut state = session.lock().unwrap();
        if !at_pause(&state, run_id, pause_id) || state.emulations.stopped { return Ok(()); }
        state.emulations.stop(|id| cancelled.push(id))
    };
    // Also invalidates automatic debounces, including on a remounted panel.
    crate::session::emit_session_event(&session, &app);
    for id in cancelled { emit_probe_end(&app, &session_id, run_id, pause_id, &id, None); }
    if let Some((endpoint, ticket)) = control {
        super::run_blocking(move || {
            endpoint.open(&session)?.cancel_emulation(ticket)
                .map_err(|e| Error::InternalCommunication(e.to_string()))
        }).await?;
    }
    Ok(())
}

/// Write text the UI produced (an emulation log) to a path the user picked in a save dialog.
#[tauri::command]
pub async fn save_text_file(path: String, contents: String) -> Result<()> {
    super::run_blocking(move || {
        std::fs::write(&path, contents)
            .map_err(|e| Error::InvalidParameter(format!("Failed to write '{}': {}", path, e)))?;
        info!("Saved text file to '{}'", path);
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::sync_channel;

    fn paused() -> SessionStateUI {
        let mut s = SessionStateUI::new(crate::state::SessionInit {
            id: "emulation".into(), name: String::new(), server_url: String::new(),
            launch_command: String::new(), working_directory: None, environment: None,
            is_local_run: true, attach_pid: None, non_invasive: false, jit_event_handle: None,
            sandbox: None, linux_guest: None, etw: None,
        });
        s.status = SessionStatusUI::Paused;
        s.emulations.advance();
        s
    }

    fn admit(s: &mut SessionStateUI, id: &str) -> EmulationProbe {
        let (run, pause) = (s.activity.id(), s.emulations.id);
        EmulationProbe::admit(s, run, pause, id.into()).unwrap().unwrap()
    }

    #[test]
    fn stop_discards_siblings_and_rejects_late_enqueue_but_only_at_this_pause() {
        let mut s = paused();
        let (run, pause) = (s.activity.id(), s.emulations.id);
        let committed = admit(&mut s, "completed");
        assert!(committed.start(&s));
        let published = committed.claim_terminal().unwrap(); // result still being serialized
        let first = admit(&mut s, "active");
        let sibling = admit(&mut s, "queued");
        assert!(first.start(&s));
        let mut cancelled = Vec::new();
        assert!(s.emulations.stop(|id| cancelled.push(id)).is_none()); // still reserving
        assert!(s.emulations.stop(|_| panic!("duplicate cancellation")).is_none());
        assert_eq!(cancelled, ["active", "queued"]);
        assert_eq!(published, "completed");
        drop(committed);
        assert!(!first.active());
        assert_eq!(s.activity.count(ActivityKind::Emulation), 1); // only first is draining
        assert!(!sibling.start(&s));
        assert!(EmulationProbe::admit(&mut s, run, pause, "late".into()).unwrap().is_none());

        s.emulations.advance(); // same registers/PC, different physical pause
        assert!(EmulationProbe::admit(&mut s, run, pause, "stale".into()).unwrap().is_none());
        let next = admit(&mut s, "next");
        assert!(next.start(&s));
        assert!(first.claim_terminal().is_none());
        drop(first);
        assert_eq!(s.activity.count(ActivityKind::Emulation), 1);
        assert_eq!(next.claim_terminal().as_deref(), Some("next"));
        assert!(next.claim_terminal().is_none());
        drop(next);
        assert_eq!(s.activity.count(ActivityKind::Emulation), 0);
        let replacement = paused(); // same session and pause number, different process run
        assert!(!at_pause(&replacement, run, pause));
    }

    #[test]
    fn stop_between_enrichment_requests_prevents_next_rpc_and_publication() {
        let mut s = paused();
        let probe = admit(&mut s, "trace");
        assert!(probe.start(&s));
        probe.native_finished();
        let (entered, in_rpc) = sync_channel(0);
        let (resume, release) = sync_channel(0);
        std::thread::scope(|scope| {
            let worker = scope.spawn(move || {
                let mut calls = 0;
                crate::session::instruction_info(probe.enrichment_steps(&[1, 2]), |_| {
                    calls += 1;
                    if calls == 1 {
                        entered.send(()).unwrap();
                        release.recv().unwrap();
                    }
                    None
                });
                (calls, probe.claim_terminal())
            });
            in_rpc.recv().unwrap();
            let control = s.emulations.stop(|id| assert_eq!(id, "trace"));
            resume.send(()).unwrap();
            assert!(control.is_none()); // no native ticket left
            assert_eq!(worker.join().unwrap(), (1, None));
        });
    }

    #[test]
    fn primary_disconnect_after_stop_reaches_the_paused_loop_owner() {
        use joybug_core::framed_json_stream::FramedJsonStream;
        use joybug_core::protocol::{DebugEvent, DebuggerRequest, DebuggerResponse, EmulationMode, PROTOCOL_FINGERPRINT};

        let mut s = paused();
        let probe = admit(&mut s, "disconnect");
        let receiver = s.ui_receiver.take().unwrap();
        s.ui_sender.take().unwrap().send(UICommand::Emulate {
            probe, max_instructions: 1, mode: EmulationMode::Basic,
            exit_condition: None, memory_reads: Vec::new(),
        }.into()).unwrap();
        let state = Arc::new(Mutex::new(s));

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let peer_state = state.clone();
        let peer = std::thread::spawn(move || {
            let mut lane = FramedJsonStream::new(listener.accept().unwrap().0);
            assert!(matches!(lane.receive::<DebuggerRequest>().unwrap(), DebuggerRequest::Hello { .. }));
            lane.send(&DebuggerResponse::Hello {
                fingerprint: PROTOCOL_FINGERPRINT, server: "disconnect test".into(), version: "0".into(),
            }).unwrap();
            assert!(matches!(lane.receive::<DebuggerRequest>().unwrap(), DebuggerRequest::ReserveEmulation { pid: 1 }));
            let mut state = peer_state.lock().unwrap();
            assert!(state.emulations.stop(|id| assert_eq!(id, "disconnect")).is_none());
            // Drop the actual execution socket instead of delivering a cancellation reply.
        });
        let mut client = crate::session::types::DebugSession::new(state, Some(&address)).unwrap();
        let event = DebugEvent::Breakpoint { pid: 1, tid: 1, address: 0 };
        let result = crate::session::handle_ui_commands(&receiver, &mut client, &None, &event);
        peer.join().unwrap();
        assert!(matches!(result, Err(Error::ConnectionFailed(_))), "{result:?}");
    }
}
