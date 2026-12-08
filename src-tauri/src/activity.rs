//! Finite work belongs to a process run, not its reusable session ID. Workers
//! retain that run through completion, including when the caller has gone away.
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Serialize, Serializer};
use tauri::{AppHandle, Emitter, State};

use crate::state::SessionStatesMap;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ActivityKind {
    Emulation, ImagePatches, MemorySearch, ValueScan, PointerScan, StringScan,
    Decompile, FunctionGraph, Dump, CoverageSetup, CoverageRemoval, ModuleImage,
    SourceIndex, SourceVerify, SavedPatches, ModuleBreakpoints,
}

// For a group, stopping takes precedence over running; queued means *all* wait.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "snake_case")]
enum Phase { Queued, Running, Stopping }

struct Job { id: u64, kind: ActivityKind, phase: Phase, start: Instant }

#[derive(Default)]
struct Active {
    revision: u64,
    jobs: Vec<Job>,
}

#[derive(Clone, Serialize)]
struct Group {
    kind: ActivityKind,
    count: usize,
    oldest_id: u64,
    // Compare exact ages: rounding before choosing the oldest would let its
    // identity oscillate when two workers started within the same millisecond.
    #[serde(rename = "age_ms", serialize_with = "serialize_ms")]
    age: Duration,
    state: Phase,
}

fn serialize_ms<S: Serializer>(age: &Duration, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_u64(age.as_millis() as u64)
}

#[derive(Clone, Serialize)]
pub(crate) struct ActivitySnapshot {
    session_id: Arc<str>,
    run_id: u64,
    revision: u64,
    jobs: Vec<Group>,
}

struct Run {
    id: u64,
    session: Arc<str>,
    app: Option<AppHandle>,
    active: Mutex<Active>,
}

impl Run {
    fn snapshot(&self, active: &Active) -> ActivitySnapshot {
        let now = Instant::now();
        let mut groups = Vec::<Group>::new();
        for job in &active.jobs {
            let age = now.duration_since(job.start);
            if let Some(group) = groups.iter_mut().find(|g| g.kind == job.kind) {
                group.count += 1;
                if age > group.age {
                    group.age = age;
                    group.oldest_id = job.id;
                }
                group.state = group.state.max(job.phase);
            } else {
                groups.push(Group { kind: job.kind, count: 1, oldest_id: job.id, age, state: job.phase });
            }
        }
        ActivitySnapshot { session_id: self.session.clone(), run_id: self.id, revision: active.revision, jobs: groups }
    }

    // Snapshot under the mutation lock, send outside it. Revisions order events
    // even when concurrent workers publish in reverse order.
    fn change<R>(&self, update: impl FnOnce(&mut Active) -> R) -> R {
        let mut active = self.active.lock().unwrap();
        active.revision += 1;
        let result = update(&mut active);
        if let Some(app) = &self.app {
            let snapshot = self.snapshot(&active);
            drop(active);
            let _ = app.emit("session-activity-changed", snapshot);
        }
        result
    }
}

#[derive(Clone)]
pub(crate) struct ActivityRun(Arc<Run>);

impl std::fmt::Debug for ActivityRun {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("ActivityRun").field(&self.id()).finish()
    }
}

impl ActivityRun {
    pub(crate) fn new(session: &str, app: Option<AppHandle>) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        Self(Arc::new(Run { id: NEXT.fetch_add(1, Ordering::Relaxed), session: session.into(), app, active: Mutex::default() }))
    }

    pub(crate) fn id(&self) -> u64 { self.0.id }

    pub(crate) fn begin(&self, kind: ActivityKind) -> ActivityGuard { self.begin_at(kind, Instant::now()) }
    pub(crate) fn begin_at(&self, kind: ActivityKind, start: Instant) -> ActivityGuard { self.start(kind, Phase::Running, start) }
    pub(crate) fn begin_queued(&self, kind: ActivityKind) -> ActivityGuard { self.start(kind, Phase::Queued, Instant::now()) }

    fn start(&self, kind: ActivityKind, phase: Phase, start: Instant) -> ActivityGuard {
        let id = self.0.change(|active| {
            let id = active.revision;
            active.jobs.push(Job { id, kind, phase, start });
            id
        });
        ActivityGuard { run: self.clone(), id }
    }

    fn snapshot(&self) -> ActivitySnapshot { self.0.snapshot(&self.0.active.lock().unwrap()) }

    #[cfg(test)]
    pub(crate) fn count(&self, kind: ActivityKind) -> usize {
        self.0.active.lock().unwrap().jobs.iter().filter(|job| job.kind == kind).count()
    }
}

#[must_use = "retain the guard until the worker retires"]
pub(crate) struct ActivityGuard { run: ActivityRun, id: u64 }

impl ActivityGuard {
    fn set(&self, phase: Phase) {
        self.run.0.change(|active| {
            let job = active.jobs.iter_mut().find(|job| job.id == self.id).expect("live activity guard");
            job.phase = job.phase.max(phase);
        });
    }
    pub(crate) fn running(&self) { self.set(Phase::Running); }
    pub(crate) fn stopping(&self) { self.set(Phase::Stopping); }
}

impl Drop for ActivityGuard {
    fn drop(&mut self) { self.run.0.change(|a| a.jobs.retain(|job| job.id != self.id)); }
}

#[tauri::command]
pub(crate) fn get_session_activity(session_id: String, session_states: State<'_, SessionStatesMap>) -> crate::error::Result<ActivitySnapshot> {
    let session = crate::commands::get_session_arc(&session_id, &session_states)?;
    let run = session.lock().unwrap().activity.clone();
    Ok(run.snapshot())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;

    #[test]
    fn joining_older_work_uses_its_start_until_that_worker_finishes() {
        let run = ActivityRun::new("session", None);
        let start = Instant::now();
        let current = run.begin_at(ActivityKind::Decompile, start);
        let old = run.begin_at(ActivityKind::Decompile, start - Duration::from_secs(10));
        let during = run.snapshot();
        assert_eq!(during.jobs[0].count, 2);
        assert_eq!(during.jobs[0].oldest_id, old.id);
        assert!(during.jobs[0].age >= Duration::from_secs(10));
        drop(old);
        let after = run.snapshot();
        assert_eq!(after.jobs[0].count, 1);
        assert_eq!(after.jobs[0].oldest_id, current.id);
        assert!(after.jobs[0].age <= start.elapsed());
    }

    #[test]
    fn late_worker_retires_only_its_own_run_and_job() {
        let old = ActivityRun::new("session", None);
        let active = old.begin(ActivityKind::Emulation);
        let queued = old.begin_queued(ActivityKind::Emulation);
        let snapshot = old.snapshot();
        assert_eq!(snapshot.jobs[0].count, 2);
        assert_eq!(snapshot.jobs[0].state, Phase::Running);
        active.stopping();
        drop(queued);
        let gate = Arc::new(Barrier::new(2));
        let ack = gate.clone();
        let worker = std::thread::spawn(move || { ack.wait(); drop(active); });
        let new = ActivityRun::new("session", None);
        let _replacement = new.begin(ActivityKind::Emulation);
        assert_ne!(new.id(), old.id());
        assert_eq!(old.snapshot().jobs[0].state, Phase::Stopping);
        gate.wait();
        worker.join().unwrap();
        assert!(old.snapshot().jobs.is_empty());
        assert!(old.snapshot().revision > snapshot.revision);
        assert_eq!(new.snapshot().jobs[0].state, Phase::Running);
    }
}
