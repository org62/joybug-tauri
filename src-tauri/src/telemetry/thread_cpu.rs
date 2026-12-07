//! Sample cumulative CPU time for the debugger process, not its debuggees.
//! Only differences between observations of the same thread lifetime go on wire.
mod platform;

use std::cell::OnceCell;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use super::anonymize::{ThreadCpu, ThreadCpuLine, ThreadRole};
use super::{push_pending, Pending, Shared};
use joybug_core::perf;

struct Reading {
    tid: u64,
    birth: u64,
    cpu_us: u64,
}

struct Tag { since: Instant, role: ThreadRole, th: u64 }
static TAGS: LazyLock<Mutex<HashMap<u64, Tag>>> = LazyLock::new(Mutex::default);

struct Registration(u64);
impl Drop for Registration {
    fn drop(&mut self) { TAGS.lock().unwrap().remove(&self.0); }
}
thread_local! { static REGISTERED: OnceCell<Registration> = const { OnceCell::new() }; }

pub(super) fn register(role: ThreadRole) {
    REGISTERED.with(|slot| {
        slot.get_or_init(|| {
            let tid = platform::current_tid();
            if tid != 0 {
                TAGS.lock().unwrap().insert(tid, Tag { since: Instant::now(), role, th: perf::thread_no() });
            }
            Registration(tid)
        });
    });
}

/// Separate from delivery: a collector POST must not interrupt observation of
/// short-lived native threads. Only settings changes and shutdown wake a parked sampler.
pub(super) fn run(shared: &Shared) {
    register(ThreadRole::CpuSampler);
    let mut sampler = Sampler::default();
    let mut epoch = 0;
    let mut next = Instant::now();
    loop {
        let (generation, active, closing) = {
            let state = shared.config.lock().unwrap();
            (state.epoch, state.current.active(), state.closing)
        };
        if !active {
            if closing { return; }
            std::thread::park();
            continue;
        }
        let now = Instant::now();
        if generation != epoch {
            // Keep matching native identities, but don't charge CPU from before
            // the current destinations were enabled.
            epoch = generation;
            sampler.previous = None;
        } else if !closing && now < next {
            std::thread::park_timeout(next - now);
            continue;
        }
        next = now + Duration::from_secs(2);
        if let Some(line) = sampler.sample(now) {
            // Discard an observation that straddled a consent change.
            if shared.config.lock().unwrap().epoch == epoch {
                push_pending(shared, Pending::Cpu { epoch, line });
            }
        }
        if closing { return; }
    }
}

struct Counter { index: u64, cpu_us: u64, seen: Instant }

#[derive(Default)]
struct Sampler {
    previous: Option<(Instant, u64)>,
    counters: HashMap<(u64, u64), Counter>,
    next_index: u64,
    readings: Vec<Reading>,
    failed: bool,
}

impl Sampler {
    fn sample(&mut self, now: Instant) -> Option<ThreadCpuLine> {
        let wall = perf::now_us();
        self.readings.clear();
        if let Err(error) = platform::snapshot(&mut self.readings) {
            if !self.failed { tracing::warn!("could not sample debugger thread CPU: {error}"); }
            self.failed = true;
            self.previous = None;
            return None;
        }
        self.failed = false;
        self.observe(now, wall)
    }

    fn observe(&mut self, now: Instant, wall: u64) -> Option<ThreadCpuLine> {
        let previous = self.previous.replace((now, wall));
        let mut threads = Vec::new();
        let tags = TAGS.lock().unwrap();
        for reading in &self.readings {
            let counter = self.counters.entry((reading.tid, reading.birth)).or_insert_with(|| {
                self.next_index += 1;
                Counter { index: self.next_index, cpu_us: reading.cpu_us, seen: now }
            });
            let old = std::mem::replace(&mut counter.cpu_us, reading.cpu_us);
            counter.seen = now;
            if previous.is_some() && reading.cpu_us > old {
                // A registration newer than the snapshot could belong to a reused TID.
                let tag = tags.get(&reading.tid).filter(|tag| tag.since <= now);
                threads.push(ThreadCpu { i: counter.index, cpu_us: reading.cpu_us - old,
                    role: tag.map(|t| t.role), th: tag.map(|t| t.th) });
            }
        }
        drop(tags);
        self.counters.retain(|_, c| c.seen == now);
        let (start, t) = previous?;
        let d = now.duration_since(start).as_micros() as u64;
        (d > 0).then_some(ThreadCpuLine { t, d, threads })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn charge_only_matching_lifetimes_and_never_export_native_identifiers() {
        let mut sampler = Sampler::default();
        let start = Instant::now();
        let mut sample = |second, birth, cpu_us| {
            sampler.readings = vec![Reading { tid: 787878, birth, cpu_us }];
            sampler.observe(start + Duration::from_secs(second), 100 + second * 1_000_000)
        };
        assert!(sample(0, 676767, 400).is_none());
        let active = sample(1, 676767, 450).unwrap();
        assert_eq!((active.t, active.d, active.threads[0].cpu_us), (100, 1_000_000, 50));
        let wire = serde_json::to_string(&super::super::anonymize::Line::ThreadCpu(active.clone())).unwrap();
        assert!(!wire.contains("787878") && !wire.contains("676767"));
        assert!(sample(2, 1234, 650).unwrap().threads.is_empty());
        let reused = sample(3, 1234, 675).unwrap();
        assert_eq!(reused.threads[0].cpu_us, 25);
        assert_ne!(reused.threads[0].i, active.threads[0].i);
    }
}
