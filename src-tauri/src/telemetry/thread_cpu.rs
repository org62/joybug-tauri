//! Sample cumulative CPU time for the debugger process, not its debuggees.
//! Only differences between observations of the same thread lifetime go on wire.
mod platform;
#[cfg(all(windows, any(target_arch = "x86_64", target_arch = "aarch64")))]
#[path = "thread_cpu/windows_stack.rs"]
mod stack;
#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64", target_arch = "riscv64")))]
#[path = "thread_cpu/linux_stack.rs"]
mod stack;
#[cfg(not(any(all(windows, any(target_arch = "x86_64", target_arch = "aarch64")), all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64", target_arch = "riscv64")))))]
mod stack {
    use crate::telemetry::anonymize::StackError;
    pub(super) fn capture(_: u64, _: u64) -> Result<Vec<Option<u64>>, StackError> {
        Err(StackError::Unavailable)
    }
}

use std::cell::OnceCell;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use super::anonymize::{HotStack, ThreadCpu, ThreadCpuLine, ThreadRole};
use super::{push_pending, Pending, Shared};
use joybug_core::perf;

struct Reading {
    tid: u64,
    birth: u64,
    cpu_us: u64,
}

struct Tag { since: Instant, role: Option<ThreadRole>, th: u64 }
static TAGS: LazyLock<Mutex<HashMap<u64, Tag>>> = LazyLock::new(Mutex::default);

struct Registration(u64);
impl Drop for Registration {
    fn drop(&mut self) { TAGS.lock().unwrap().remove(&self.0); }
}
thread_local! { static REGISTERED: OnceCell<Registration> = const { OnceCell::new() }; }

pub(super) fn register(role: ThreadRole) {
    register_thread(Some(role));
}

pub(super) fn register_worker() {
    register_thread(None);
}

fn register_thread(role: Option<ThreadRole>) {
    REGISTERED.with(|slot| {
        if let Some(registration) = slot.get() {
            // An already-named thread keeps its role when it does worker work.
            // Conversely, a worker may acquire a named role later.
            if role.is_some() {
                if let Some(tag) = TAGS.lock().unwrap().get_mut(&registration.0) {
                    tag.role = tag.role.or(role);
                }
            }
        } else {
            let tid = platform::current_tid();
            if tid != 0 {
                TAGS.lock().unwrap().insert(tid, Tag { since: Instant::now(), role, th: perf::thread_no() });
            }
            let _ = slot.set(Registration(tid));
        }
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
        let (generation, active, hot_stacks, closing) = {
            let state = shared.config.lock().unwrap();
            (state.epoch, state.current.active(), state.can_capture_stacks(), state.closing)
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
                let hot = if hot_stacks { sampler.hottest(&line) } else { [None; 2] };
                push_pending(shared, Pending::Cpu { epoch, line });
                capture_burst(shared, epoch, hot);
            }
        }
        if closing { return; }
    }
}

#[derive(Clone, Copy)]
struct Candidate { tid: u64, birth: u64, index: u64 }

/// Take a bounded burst on the measured threads. No Joybug locks across the OS walk.
fn capture_burst(shared: &Shared, epoch: u64, mut hot: [Option<Candidate>; 2]) {
    let consent = || {
        let state = shared.config.lock().unwrap();
        state.epoch == epoch && state.can_capture_stacks()
    };
    for round in 0..3 {
        if hot.iter().all(Option::is_none) { break; }
        if round != 0 { std::thread::park_timeout(Duration::from_millis(20)); }
        for slot in &mut hot {
            let Some(thread) = *slot else { continue };
            if !consent() { return; }
            let t = perf::now_us();
            let (frames, error) = match stack::capture(thread.tid, thread.birth) {
                Ok(frames) => (frames, None),
                Err(error) => { *slot = None; (Vec::new(), Some(error)) }
            };
            let end = perf::now_us();
            // Admit under the settings lock (same lock order as flush). The file
            // destination is then final, even if consent changes before delivery.
            let state = shared.config.lock().unwrap();
            if state.epoch != epoch || !state.current.hot_stacks { return; }
            push_pending(shared, Pending::HotStack(HotStack {
                t, end, i: thread.index, frames, error,
            }));
        }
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
    fn hottest(&self, line: &ThreadCpuLine) -> [Option<Candidate>; 2] {
        let mut top: [Option<&ThreadCpu>; 2] = [None; 2];
        if line.d < 2_000_000 { return [None; 2]; }
        for thread in &line.threads {
            if thread.role == Some(ThreadRole::CpuSampler) || thread.cpu_us <= line.d * 4 / 5 { continue; }
            if top[0].is_none_or(|first| thread.cpu_us > first.cpu_us) {
                top[1] = top[0].replace(thread);
            } else if top[1].is_none_or(|second| thread.cpu_us > second.cpu_us) {
                top[1] = Some(thread);
            }
        }
        top.map(|entry| {
            let index = entry?.i;
            self.counters.iter().find_map(|(&(tid, birth), counter)|
                (counter.index == index).then_some(Candidate { tid, birth, index }))
        })
    }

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
                    role: tag.and_then(|t| t.role), th: tag.map(|t| t.th) });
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
    fn selects_two_hottest_lifetimes_but_not_sampler_or_threshold() {
        let now = Instant::now();
        let mut sampler = Sampler::default();
        let cpus = [1_600_000, 1_600_001, 1_900_000, 1_800_000, 2_000_000];
        sampler.readings = (0..5).map(|tid| Reading { tid, birth: 101 + tid, cpu_us: 0 }).collect();
        sampler.observe(now, 1);
        for (r, cpu) in sampler.readings.iter_mut().zip(cpus) { r.cpu_us = cpu; }
        let mut line = sampler.observe(now + Duration::from_secs(2), 2_000_001).unwrap();
        line.threads[4].role = Some(ThreadRole::CpuSampler);
        let ids = |line: &ThreadCpuLine| sampler.hottest(line).map(|c| c.map(|c| (c.tid, c.birth)));
        assert_eq!(ids(&line), [Some((2, 103)), Some((3, 104))]);
        line.threads.truncate(2);
        assert_eq!(ids(&line), [Some((1, 102)), None]);
        line.d -= 1;
        assert_eq!(ids(&line), [None; 2]);
    }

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
