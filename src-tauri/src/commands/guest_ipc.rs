//! Keep the paused command queue as the sole authority on command order. Only
//! inspection that needs a blocking relay goes to a worker, with its run pinned
//! before scheduling so it cannot discover a different target on arrival.
use std::{cell::Cell, sync::{Arc, Mutex}};
use tauri::{ipc::{Invoke, InvokeBody}, Manager};
use crate::state::{SessionStateUI, SessionStatesMap, SessionStatusUI};

use crate::activity::ActivityRun;
use crate::error::{Error, Result};
use tokio::sync::oneshot;

type Handler = fn(Invoke) -> bool;
thread_local! { static PAUSED_INGRESS: Cell<bool> = const { Cell::new(false) }; }

pub(super) fn paused_ingress() -> bool { PAUSED_INGRESS.get() }

// Tauri's generated synchronous dispatch takes only Invoke. Transfer the run
// captured at ingress to its handler on this blocking thread, not via UI data.
thread_local! { static SCAN_RUN: Cell<Option<ActivityRun>> = const { Cell::new(None) }; }

pub(super) fn scan_run() -> Result<ActivityRun> {
    SCAN_RUN.take().ok_or_else(|| Error::InternalCommunication("Missing scan admission".into()))
}

/// Stateful scanner requests must reach their connection in ingress order.
/// Wait asynchronously for the predecessor, never on the UI or blocking pool.
#[derive(Default)]
pub(crate) struct ScanQueue {
    tail: Option<(u64, oneshot::Receiver<()>)>,
}

impl ScanQueue {
    fn submit(&mut self, run_id: u64, job: impl FnOnce() + Send + 'static) {
        let (done, tail) = oneshot::channel();
        let previous = self.tail.replace((run_id, tail)).filter(|(id, _)| *id == run_id);
        tauri::async_runtime::spawn(async move {
            if let Some((_, previous)) = previous { let _ = previous.await; }
            if let Err(error) = tauri::async_runtime::spawn_blocking(move || {
                let _done = done; // Wake the successor on return or unwind.
                job();
            }).await {
                tracing::error!(%error, "Scan worker failed");
            }
        });
    }
}

pub(crate) fn desktop_job(invoke: Invoke, dispatch: Handler) -> bool {
    let Some(session) = session(&invoke) else {
        invoke.resolver.reject("Session not found");
        return true;
    };
    let Some(run_id) = (match invoke.message.payload() {
        InvokeBody::Json(payload) => payload.get("runId").and_then(|id| id.as_u64()),
        _ => None,
    }) else {
        invoke.resolver.reject("A scan request requires a numeric runId");
        return true;
    };
    let mut state = session.lock().unwrap();
    if state.activity.id() != run_id {
        invoke.resolver.reject(Error::InvalidSessionState("Process changed".into()));
        return true;
    }
    if state.linux_guest.is_some() {
        invoke.resolver.reject("Operation is not available in a launch-only Linux guest session");
        return true;
    }
    let pin = match state.guest_lifecycle.desktop_use() {
        Ok(pin) => pin,
        Err(e) => { invoke.resolver.reject(e); return true; }
    };
    let run = state.activity.clone();
    state.scan_queue.submit(run.id(), move || {
        let _pin = pin;
        SCAN_RUN.set(Some(run));
        dispatch(invoke);
        drop(SCAN_RUN.take()); // Argument rejection need not enter the command body.
    });
    true
}

pub(crate) fn session(invoke: &Invoke) -> Option<Arc<Mutex<SessionStateUI>>> {
    let InvokeBody::Json(payload) = invoke.message.payload() else { return None };
    let id = payload.get("sessionId")?.as_str()?;
    invoke.message.webview_ref().state::<SessionStatesMap>().lock().unwrap().get(id).cloned()
}

pub(crate) fn inspect(invoke: Invoke, dispatch: Handler, always_async: bool, mixed: bool) -> bool {
    let Some(session) = session(&invoke) else { return dispatch(invoke) };
    let mut state = session.lock().unwrap();
    if state.linux_guest.is_some() {
        if mixed && !matches!(state.status, SessionStatusUI::Running) {
            drop(state);
            // A concurrent resume may overtake this lookup. In that case reject
            // the stale pause, never start a provider CLI on the ingress thread.
            return PAUSED_INGRESS.with(|flag| {
                flag.set(true);
                let handled = dispatch(invoke);
                flag.set(false);
                handled
            });
        }
        let pin = state.guest_lifecycle.acquire();
        drop(state);
        if let Some(pin) = pin {
            tauri::async_runtime::spawn_blocking(move || { let _pin = pin; dispatch(invoke) });
        } else {
            invoke.resolver.reject("Guest process unavailable");
        }
    } else if always_async {
        let pin = match state.guest_lifecycle.desktop_use() {
            Ok(pin) => pin,
            Err(error) => { invoke.resolver.reject(error.to_string()); return true; }
        };
        drop(state);
        tauri::async_runtime::spawn_blocking(move || { let _pin = pin; dispatch(invoke) });
    } else {
        drop(state);
        return dispatch(invoke);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::ScanQueue;
    use std::{sync::mpsc, time::Duration};

    #[test]
    fn scanner_commands_are_fifo_but_a_restarted_run_is_independent() {
        const WAIT: Duration = Duration::from_secs(10);
        let mut queue = ScanQueue::default();
        let (log, events) = mpsc::channel();
        let (release, wait) = mpsc::channel();
        let first = log.clone();
        queue.submit(1, move || {
            first.send("start").unwrap();
            wait.recv_timeout(WAIT).unwrap();
        });
        assert_eq!(events.recv_timeout(WAIT), Ok("start"));
        for next in ["filter", "page", "reset"] {
            let log = log.clone();
            queue.submit(1, move || log.send(next).unwrap());
        }
        queue.submit(2, move || log.send("replacement").unwrap());
        assert_eq!(events.recv_timeout(WAIT), Ok("replacement"));
        release.send(()).unwrap();
        for next in ["filter", "page", "reset"] {
            assert_eq!(events.recv_timeout(WAIT), Ok(next));
        }
    }
}
