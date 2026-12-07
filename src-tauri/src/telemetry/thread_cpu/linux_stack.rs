//! One user-mode task-clock overflow on one of our own native threads. No signal
//! handler, suspension, inheritance, stack bytes, or debuggee connection.
use super::platform::task_stat;
use crate::telemetry::anonymize::StackError;
use perf_event_open_sys::{bindings as abi, ioctls, perf_event_open};
use std::fs::File;
use std::io;
use std::ops::Range;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::FileExt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::LazyLock;

const DEPTH: usize = 32;
const WAIT_MS: i32 = 16;

fn os_error(error: io::Error) -> StackError {
    match error.raw_os_error() {
        Some(libc::EPERM | libc::EACCES) => StackError::Denied,
        Some(libc::ENOENT | libc::ESRCH) => StackError::Gone,
        _ => StackError::Unavailable,
    }
}

// The sampler's TIDs are from our procfs mount, possibly in an ancestor PID
// namespace. NSpid is outermost first, innermost last. Check the group as
// well; never pass a procfs-visible number blindly to perf_event_open.
fn local_tid(status: &File, tid: u64) -> Result<i32, StackError> {
    let mut buf = [0; 4096];
    let n = status.read_at(&mut buf, 0).map_err(os_error)?;
    namespace_tid(&buf[..n], tid, std::process::id())
}

fn namespace_tid(status: &[u8], tid: u64, own_pid: u32) -> Result<i32, StackError> {
    let field = |name: &[u8]| {
        status.split_inclusive(|&b| b == b'\n').find_map(|line| {
            // A truncated field must not turn a namespace ID into a different ID.
            std::str::from_utf8(line.strip_suffix(b"\n")?.strip_prefix(name)?).ok()
        })
    };
    let pid = field(b"NStgid:").and_then(|v| v.split_ascii_whitespace().last()?.parse::<u32>().ok());
    if pid != Some(own_pid) { return Err(StackError::Unavailable); }
    let ids = field(b"NSpid:").ok_or(StackError::Unavailable)?;
    let mut ids = ids.split_ascii_whitespace();
    let outer = ids.next().ok_or(StackError::Unavailable)?;
    if outer.parse().ok() != Some(tid) { return Err(StackError::Gone); }
    ids.last().unwrap_or(outer).parse::<i32>().ok().filter(|&v| v > 0).ok_or(StackError::Unavailable)
}

struct Image {
    base: u64,
    text: Vec<Range<u64>>,
}

impl Image {
    fn main_executable() -> Option<Self> {
        // The kernel's auxiliary vector describes the executable, not a DSO
        // containing this function. Works for test executables and renamed or
        // deleted images. No image paths, symbol lookups, or loader locks.
        let addr = unsafe { libc::getauxval(libc::AT_PHDR) };
        let n = unsafe { libc::getauxval(libc::AT_PHNUM) } as usize;
        let entry_size = unsafe { libc::getauxval(libc::AT_PHENT) } as usize;
        let page = unsafe { libc::getauxval(libc::AT_PAGESZ) };
        if addr == 0 || n == 0 || n > u16::MAX as usize || !page.is_power_of_two()
            || entry_size != size_of::<libc::Elf64_Phdr>() { return None; }
        // AT_PHDR points to the mapped, immutable table of n entries for the
        // lifetime of this program. Program headers are native-endian Elf64.
        let ph = unsafe { std::slice::from_raw_parts(addr as *const libc::Elf64_Phdr, n) };
        let bias = addr.checked_sub(ph.iter().find(|p| p.p_type == libc::PT_PHDR)?.p_vaddr)?;
        let loads = ph.iter().filter(|p| p.p_type == libc::PT_LOAD);
        let base = bias.checked_add(loads.clone().map(|p| p.p_vaddr).min()? & !(page - 1))?;
        let mut text = Vec::new();
        for p in loads.filter(|p| p.p_flags & libc::PF_X != 0) {
            let start = bias.checked_add(p.p_vaddr)?;
            text.push(start..start.checked_add(p.p_filesz)?);
        }
        (!text.is_empty()).then_some(Self { base, text })
    }

    fn rva(&self, pc: u64) -> Option<u64> {
        self.text.iter().any(|r| r.contains(&pc)).then(|| pc - self.base)
    }
}

static IMAGE: LazyLock<Option<Image>> = LazyLock::new(Image::main_executable);

struct Ring { ptr: *mut libc::c_void, page: usize }

impl Ring {
    fn new(event: &OwnedFd) -> Result<Self, StackError> {
        let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
        if page < size_of::<abi::perf_event_mmap_page>() as libc::c_long { return Err(StackError::Unavailable); }
        let page = page as usize;
        let ptr = unsafe { libc::mmap(std::ptr::null_mut(), page * 2, libc::PROT_READ | libc::PROT_WRITE,
                                      libc::MAP_SHARED, event.as_raw_fd(), 0) };
        if ptr == libc::MAP_FAILED { Err(os_error(io::Error::last_os_error())) } else { Ok(Self { ptr, page }) }
    }

    fn records(&self) -> Result<&[u8], StackError> {
        let meta = self.ptr.cast::<abi::perf_event_mmap_page>();
        // The producer publishes finished records via data_head. A writable,
        // forward ring cannot overwrite unconsumed records. This ring is new,
        // tail stays zero, and REFRESH(1) caps it at one sample: no wrap/copy.
        let head = unsafe { AtomicU64::from_ptr(&raw mut (*meta).data_head) }.load(Ordering::Acquire);
        if head > self.page as u64 || unsafe { (*meta).data_offset != self.page as u64 || (*meta).data_size != self.page as u64 } {
            return Err(StackError::Unavailable);
        }
        Ok(unsafe { std::slice::from_raw_parts(self.ptr.cast::<u8>().add(self.page), head as usize) })
    }
}

impl Drop for Ring {
    fn drop(&mut self) { unsafe { libc::munmap(self.ptr, self.page * 2); } }
}

fn parse(mut bytes: &[u8], pid: u32, tid: i32, image: &Image) -> Result<Vec<Option<u64>>, StackError> {
    while bytes.len() >= 8 {
        // perf_event_header { u32 type, u16 misc, u16 size }; no assumption
        // about Rust struct padding or record alignment.
        let kind = u32::from_ne_bytes(bytes[..4].try_into().unwrap());
        let misc = u16::from_ne_bytes(bytes[4..6].try_into().unwrap()) as u32;
        let len = u16::from_ne_bytes(bytes[6..8].try_into().unwrap()) as usize;
        let payload = bytes.get(8..len).ok_or(StackError::Unavailable)?;
        bytes = &bytes[len..];
        if kind != abi::PERF_RECORD_SAMPLE { continue; }
        if misc & abi::PERF_RECORD_MISC_CPUMODE_MASK != abi::PERF_RECORD_MISC_USER || payload.len() < 16 {
            return Err(StackError::Unavailable);
        }
        // PERF_SAMPLE_TID followed by PERF_SAMPLE_CALLCHAIN.
        if payload[..4] != pid.to_ne_bytes() || payload[4..8] != tid.to_ne_bytes() { return Err(StackError::Gone); }
        let count = u64::from_ne_bytes(payload[8..16].try_into().unwrap());
        let words = &payload[16..];
        if count > DEPTH as u64 + 1 || words.len() != count as usize * 8 { return Err(StackError::Unavailable); }
        let mut pcs = words.chunks_exact(8).map(|s| u64::from_ne_bytes(s.try_into().unwrap()));
        match pcs.next() {
            Some(abi::PERF_CONTEXT_USER) => {}
            None => return Err(StackError::NoSample),
            _ => return Err(StackError::Unavailable),
        }
        let mut frames = Vec::with_capacity(pcs.len());
        for pc in pcs {
            if pc >= abi::PERF_CONTEXT_MAX { return Err(StackError::Unavailable); }
            if pc == 0 { break; } // end of unwind, not a frame
            // The leaf is an interrupted IP. Callers are return addresses;
            // place each lookup inside the call, even at a symbol boundary.
            frames.push(image.rva(if frames.is_empty() { pc } else { pc - 1 }));
        }
        if !frames.is_empty() { return Ok(frames); }
    }
    if bytes.is_empty() { Err(StackError::NoSample) } else { Err(StackError::Unavailable) }
}

pub(super) fn capture(tid: u64, birth: u64) -> Result<Vec<Option<u64>>, StackError> {
    let task = std::path::PathBuf::from(format!("/proc/self/task/{tid}"));
    // Keep the status FD, not just the path: once this task exits the same FD
    // can never describe a replacement with a recycled numeric TID.
    let status = File::open(task.join("status")).map_err(os_error)?;
    let target = local_tid(&status, tid)?;
    let mut buf = [0; 4096];
    let n = File::open(task.join("stat")).and_then(|f| f.read_at(&mut buf, 0)).map_err(os_error)?;
    let stat = task_stat(&buf[..n]).ok_or(StackError::Unavailable)?;
    if (stat.tid, stat.birth) != (tid, birth) { return Err(StackError::Gone); }
    let image = IMAGE.as_ref().ok_or(StackError::Unavailable)?;

    let mut attr = abi::perf_event_attr::default();
    attr.size = size_of::<abi::perf_event_attr>() as u32;
    attr.type_ = abi::PERF_TYPE_SOFTWARE;
    attr.config = u64::from(abi::PERF_COUNT_SW_TASK_CLOCK);
    attr.sample_type = u64::from(abi::PERF_SAMPLE_TID | abi::PERF_SAMPLE_CALLCHAIN);
    attr.__bindgen_anon_1.sample_period = 1_000_000; // one millisecond of target CPU
    attr.__bindgen_anon_2.wakeup_events = 1;
    attr.sample_max_stack = DEPTH as u16;
    attr.set_disabled(1);
    attr.set_exclude_kernel(1);
    attr.set_exclude_callchain_kernel(1);
    attr.set_exclude_guest(1);
    attr.set_exclude_hv(1);
    let fd = unsafe { perf_event_open(&mut attr, target, -1, -1, abi::PERF_FLAG_FD_CLOEXEC.into()) };
    if fd < 0 { return Err(os_error(io::Error::last_os_error())); }
    let event = unsafe { OwnedFd::from_raw_fd(fd) };
    // perf accepts numeric IDs, not pidfds. The event is still disabled. Only
    // arm it if the original proc FD is live across perf_event_open, proving
    // that the event is bound to that same task (also across namespace IDs).
    if local_tid(&status, tid)? != target { return Err(StackError::Gone); }
    let ring = Ring::new(&event)?;
    if unsafe { ioctls::REFRESH(fd, 1) } < 0 { return Err(os_error(io::Error::last_os_error())); }
    let mut poll = libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
    let ready = unsafe { libc::poll(&mut poll, 1, WAIT_MS) };
    let poll_error = (ready < 0).then(io::Error::last_os_error);
    if local_tid(&status, tid)? != target { return Err(StackError::Gone); }
    if let Some(error) = poll_error { return Err(os_error(error)); }
    if ready == 0 { return Err(StackError::NoSample); }
    // REFRESH's final overflow can wake poll with HUP instead of IN.
    parse(ring.records()?, std::process::id(), target, image)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(pcs: &[u64]) -> Vec<u8> {
        let mut v = abi::PERF_RECORD_SAMPLE.to_ne_bytes().to_vec();
        v.extend((abi::PERF_RECORD_MISC_USER as u16).to_ne_bytes());
        v.extend(((24 + pcs.len() * 8) as u16).to_ne_bytes());
        v.extend(3u32.to_ne_bytes());
        v.extend(7i32.to_ne_bytes());
        v.extend((pcs.len() as u64).to_ne_bytes());
        for pc in pcs { v.extend(pc.to_ne_bytes()); }
        v
    }

    #[test]
    fn perf_records_only_expose_normalized_main_image_frames() {
        let image = Image { base: 0x400000, text: vec![0x401000..0x402000] };
        let sample = sample(&[abi::PERF_CONTEXT_USER, 0x401010, 0x402000, 0x700000]);
        assert_eq!(parse(&sample, 3, 7, &image).unwrap(), [Some(0x1010), Some(0x1fff), None]);
        assert!(matches!(parse(&sample, 3, 9, &image), Err(StackError::Gone)));
        assert!(matches!(parse(&sample[..sample.len()-1], 3, 7, &image), Err(StackError::Unavailable)));
    }

    #[test]
    fn ignores_empty_and_non_user_chains() {
        let image = Image { base: 0, text: vec![] };
        for pcs in [&[][..], &[abi::PERF_CONTEXT_USER], &[abi::PERF_CONTEXT_USER, 0]] {
            assert!(matches!(parse(&sample(pcs), 3, 7, &image), Err(StackError::NoSample)));
        }
        for pcs in [&[abi::PERF_CONTEXT_KERNEL, 0x4000], &[abi::PERF_CONTEXT_USER, abi::PERF_CONTEXT_KERNEL]] {
            assert!(matches!(parse(&sample(pcs), 3, 7, &image), Err(StackError::Unavailable)));
        }
    }

    #[test]
    fn translates_only_a_complete_tid_field_for_our_thread_group() {
        let status = b"NStgid:\t100 10 1\nNSpid:\t101 11 2\n";
        assert_eq!(namespace_tid(status, 101, 1).unwrap(), 2);
        assert!(namespace_tid(status, 101, 99).is_err());
        assert!(namespace_tid(status, 777, 1).is_err());
        assert!(namespace_tid(&status[..status.len() - 1], 101, 1).is_err());
    }

    #[test]
    fn runtime_image_contains_the_test_binarys_code_but_not_its_data() {
        let image = IMAGE.as_ref().expect("test ELF has no supported executable segment");
        let pc = capture as *const () as usize as u64;
        assert!(image.rva(pc).is_some());
        assert!(image.rva(&raw const IMAGE as usize as u64).is_none());
    }
}
