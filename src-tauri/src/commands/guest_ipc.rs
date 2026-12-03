//! Keep the paused command queue as the sole authority on command order. Only
//! inspection that needs a blocking relay goes to a worker, with its run pinned
//! before scheduling so it cannot discover a different target on arrival.
use std::{cell::Cell, sync::{Arc, Mutex}};
use tauri::{ipc::{Invoke, InvokeBody}, Manager};
use crate::state::{SessionStateUI, SessionStatesMap, SessionStatusUI};

type Handler = fn(Invoke) -> bool;
thread_local! { static PAUSED_INGRESS: Cell<bool> = const { Cell::new(false) }; }

pub(super) fn paused_ingress() -> bool { PAUSED_INGRESS.get() }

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
