//! Cumulative counters for Joybug's native threads, not its debuggee or child processes.
//! `birth` is an opaque, OS-local creation stamp; pair it with `tid` across samples.

pub(super) use imp::current_tid;
#[cfg(windows)]
pub(super) use imp::thread_times;
#[cfg(target_os = "linux")]
pub(super) use imp::task_stat;

pub(super) fn snapshot(out: &mut Vec<super::Reading>) -> std::io::Result<()> {
    imp::snapshot(out)?;
    // A live process always has at least this calling thread. An empty OS result
    // is unavailable counters, not evidence of a completely idle interval.
    if out.is_empty() {
        return Err(std::io::Error::other("no native thread CPU counters available"));
    }
    Ok(())
}

#[cfg(windows)]
mod imp {
    use super::super::Reading;
    use std::io;
    use std::mem::{size_of, zeroed};
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::{ERROR_NO_MORE_ITEMS, ERROR_SUCCESS, FILETIME, HANDLE};
    use windows_sys::Win32::System::Diagnostics::ProcessSnapshotting::{
        PssCaptureSnapshot, PssFreeSnapshot, PssWalkMarkerCreate, PssWalkMarkerFree,
        PssWalkSnapshot, HPSS, HPSSWALK, PSS_CAPTURE_THREADS, PSS_THREAD_ENTRY, PSS_WALK_THREADS,
    };
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, GetCurrentThreadId, GetProcessIdOfThread, GetThreadTimes, OpenThread,
        THREAD_QUERY_LIMITED_INFORMATION,
    };

    pub fn current_tid() -> u64 {
        u64::from(unsafe { GetCurrentThreadId() })
    }

    struct Snapshot(HPSS);
    impl Drop for Snapshot {
        fn drop(&mut self) {
            unsafe { PssFreeSnapshot(GetCurrentProcess(), self.0) };
        }
    }

    struct Marker(HPSSWALK);
    impl Drop for Marker {
        fn drop(&mut self) {
            unsafe { PssWalkMarkerFree(self.0) };
        }
    }

    fn check(status: u32) -> io::Result<()> {
        if status == ERROR_SUCCESS {
            Ok(())
        } else {
            Err(io::Error::from_raw_os_error(status as i32))
        }
    }

    fn units(time: FILETIME) -> u64 {
        (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
    }

    pub(in super::super) fn thread_times(thread: HANDLE) -> Option<(u64, u64)> {
        let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let (mut birth, mut exit, mut kernel, mut user) = (zero, zero, zero, zero);
        if unsafe { GetThreadTimes(thread, &mut birth, &mut exit, &mut kernel, &mut user) } == 0 {
            return None;
        }
        Some((units(birth), (units(kernel) + units(user)) / 10)) // FILETIME to µs
    }

    fn reading(tid: u32, pid: u32) -> Option<Reading> {
        // PSS_CAPTURE_THREADS only guarantees IDs. Open the thread for its times and
        // check the owner on that same handle: it may have exited and its TID been reused.
        let raw = unsafe { OpenThread(THREAD_QUERY_LIMITED_INFORMATION, 0, tid) };
        if raw.is_null() {
            return None;
        }
        let thread = unsafe { OwnedHandle::from_raw_handle(raw) };
        if unsafe { GetProcessIdOfThread(thread.as_raw_handle()) } != pid {
            return None;
        }
        let (birth, cpu_us) = thread_times(thread.as_raw_handle())?;
        Some(Reading { tid: u64::from(tid), birth, cpu_us })
    }

    pub fn snapshot(out: &mut Vec<Reading>) -> io::Result<()> {
        let mut handle = null_mut();
        check(unsafe { PssCaptureSnapshot(GetCurrentProcess(), PSS_CAPTURE_THREADS, 0, &mut handle) })?;
        let snapshot = Snapshot(handle);
        let mut handle = null_mut();
        check(unsafe { PssWalkMarkerCreate(null(), &mut handle) })?;
        let marker = Marker(handle);
        let pid = std::process::id();
        let mut entry: PSS_THREAD_ENTRY = unsafe { zeroed() };
        loop {
            let status = unsafe {
                PssWalkSnapshot(
                    snapshot.0, PSS_WALK_THREADS, marker.0,
                    (&mut entry as *mut PSS_THREAD_ENTRY).cast(), size_of::<PSS_THREAD_ENTRY>() as u32,
                )
            };
            if status == ERROR_NO_MORE_ITEMS {
                return Ok(());
            }
            check(status)?;
            if let Some(row) = reading(entry.ThreadId, pid) {
                out.push(row);
            }
        }
    }
}

#[cfg(target_os = "linux")]
mod imp {
    use super::super::Reading;
    use std::fs::{read_dir, File};
    use std::io::{self, Read};
    use std::path::PathBuf;

    pub fn current_tid() -> u64 {
        // gettid() is relative to the caller's PID namespace; the /proc mount
        // used for sampling can belong to an ancestor namespace.
        std::fs::read_link("/proc/thread-self")
            .ok()
            .and_then(|path| path.file_name()?.to_str()?.parse().ok())
            .unwrap_or(0)
    }

    pub(in crate::telemetry::thread_cpu) struct TaskStat {
        pub(in crate::telemetry::thread_cpu) tid: u64,
        pub(in crate::telemetry::thread_cpu) birth: u64,
        cpu_ticks: u64,
    }

    pub(in crate::telemetry::thread_cpu) fn task_stat(buf: &[u8]) -> Option<TaskStat> {
        fn number(field: &[u8]) -> Option<u64> {
            std::str::from_utf8(field).ok()?.parse().ok()
        }
        let tid = number(buf.split(|&b| b == b' ').next()?)?; // field 1
        // Field 2 is unescaped parenthesized bytes: spaces, ')' and non-UTF8 are valid.
        let end = buf.iter().rposition(|&b| b == b')')?;
        let mut fields = buf[end + 1..].split(|b| b.is_ascii_whitespace()).filter(|s| !s.is_empty());
        let user = number(fields.nth(11)?)?; // field 14, starting from field 3
        let kernel = number(fields.next()?)?; // field 15 (exclude children's times)
        let birth = number(fields.nth(6)?)?; // field 22: start time in ticks since boot
        Some(TaskStat { tid, birth, cpu_ticks: user.checked_add(kernel)? })
    }

    pub fn snapshot(out: &mut Vec<Reading>) -> io::Result<()> {
        let hz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
        if hz <= 0 {
            return Err(io::Error::other("could not determine clock tick frequency"));
        }
        let mut path = PathBuf::from("/proc/self/task");
        let mut buf = Vec::with_capacity(1024);
        for entry in read_dir(&path)? {
            path.push(entry?.file_name());
            path.push("stat");
            buf.clear();
            let read = File::open(&path).and_then(|mut f| f.read_to_end(&mut buf));
            path.pop();
            path.pop();
            if let Err(err) = read {
                // Normal race: the thread exits between readdir, open and read.
                if matches!(err.raw_os_error(), Some(libc::ENOENT | libc::ESRCH)) {
                    continue;
                }
                return Err(err);
            }
            let row = task_stat(&buf).and_then(|s| Some(Reading {
                tid: s.tid,
                birth: s.birth,
                cpu_us: s.cpu_ticks.checked_mul(1_000_000)? / hz as u64,
            }));
            out.push(row.ok_or_else(|| {
                io::Error::new(io::ErrorKind::InvalidData, "invalid proc task stat")
            })?);
        }
        Ok(())
    }
}

#[cfg(not(any(windows, target_os = "linux")))]
mod imp {
    use super::super::Reading;
    use std::io;

    pub fn current_tid() -> u64 {
        0 // No native thread IDs are collected on this platform.
    }

    pub fn snapshot(_: &mut Vec<Reading>) -> io::Result<()> {
        Err(io::Error::new(io::ErrorKind::Unsupported, "native thread CPU sampling unavailable"))
    }
}

#[cfg(all(test, any(windows, target_os = "linux")))]
mod tests {
    use super::{current_tid, snapshot};
    use super::super::Reading;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    fn row(rows: &[Reading], tid: u64) -> &Reading {
        rows.iter().find(|row| row.tid == tid).expect("known native thread absent")
    }

    #[test]
    fn native_cpu_accumulates_on_the_busy_thread() {
        std::thread::scope(|scope| {
            let (ready, idle_id) = mpsc::sync_channel(0);
            let (_keep_parked, stop) = mpsc::channel::<()>();
            scope.spawn(move || {
                ready.send(current_tid()).unwrap();
                let _ = stop.recv(); // Unblocks on normal return or panic in the test.
            });
            let busy = current_tid();
            let idle = idle_id.recv().unwrap();
            assert_ne!(busy, idle);
            let mut before = Vec::new();
            snapshot(&mut before).unwrap();
            let mut after = Vec::new();
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                // OS accounting advances in ticks, not on every instruction.
                let slice = Instant::now() + Duration::from_millis(20);
                while Instant::now() < slice {
                    std::hint::spin_loop();
                }
                after.clear();
                snapshot(&mut after).unwrap();
                let delta = |tid| {
                    let first = row(&before, tid);
                    let last = row(&after, tid);
                    assert_eq!(first.birth, last.birth);
                    last.cpu_us.checked_sub(first.cpu_us).expect("CPU time regressed")
                };
                let (work, parked) = (delta(busy), delta(idle));
                if work >= 20_000 && work > parked {
                    break;
                }
                assert!(Instant::now() < deadline, "busy: {work} us; parked: {parked} us");
            }
        });
    }
}
