//! Process-local sampling. The only work between SuspendThread and ResumeThread is
//! querying registers/page bounds and copying at most 64 KiB with kernel-checked reads.
//! No DbgHelp, symbol loader, allocator, application lock, or live stack walk there.
//! Keep the trustworthy prefix if a frame is outside the copy, lacks supported unwind
//! metadata, or interrupts a transition we cannot unwind. Never search stack words for PCs.

use super::platform;
use crate::telemetry::anonymize::StackError;
use std::mem::{size_of, zeroed};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use windows_sys::Win32::Foundation::{
    GetLastError, ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER, ERROR_INVALID_THREAD_ID, HANDLE,
    WAIT_OBJECT_0,
};
use windows_sys::Win32::System::Diagnostics::Debug::{GetThreadContext, ReadProcessMemory, CONTEXT};
use windows_sys::Win32::System::Memory::{
    VirtualQuery, MEMORY_BASIC_INFORMATION, MEM_COMMIT, MEM_IMAGE, PAGE_EXECUTE,
    PAGE_EXECUTE_READ, PAGE_EXECUTE_READWRITE, PAGE_EXECUTE_WRITECOPY, PAGE_GUARD, PAGE_READWRITE,
};
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, GetCurrentProcessId, GetProcessIdOfThread, OpenThread, ResumeThread,
    SuspendThread, WaitForSingleObject, THREAD_GET_CONTEXT, THREAD_QUERY_LIMITED_INFORMATION,
    THREAD_SUSPEND_RESUME, THREAD_SYNCHRONIZE,
};

const STACK_BYTES: usize = 64 * 1024;
const MAX_FRAMES: usize = 32;

fn last_error(thread: HANDLE) -> StackError {
    let error = unsafe { GetLastError() };
    if !thread.is_null() && unsafe { WaitForSingleObject(thread, 0) } == WAIT_OBJECT_0 {
        return StackError::Gone;
    }
    match error {
        ERROR_INVALID_PARAMETER | ERROR_INVALID_THREAD_ID => StackError::Gone,
        ERROR_ACCESS_DENIED => StackError::Denied,
        _ => StackError::Unavailable,
    }
}

fn region(addr: u64) -> Option<MEMORY_BASIC_INFORMATION> {
    let mut info = unsafe { zeroed() };
    let len = size_of::<MEMORY_BASIC_INFORMATION>();
    (unsafe { VirtualQuery(addr as _, &mut info, len) } == len).then_some(info)
}

fn read_self(addr: u64, dst: &mut [u8]) -> bool {
    let mut n = 0;
    let ok = unsafe {
        ReadProcessMemory(GetCurrentProcess(), addr as _, dst.as_mut_ptr().cast(), dst.len(), &mut n)
    };
    ok != 0 && n == dst.len()
}

fn executable_image(pc: u64) -> Option<u64> {
    let r = region(pc)?;
    const EXECUTE: u32 = PAGE_EXECUTE | PAGE_EXECUTE_READ | PAGE_EXECUTE_READWRITE | PAGE_EXECUTE_WRITECOPY;
    (r.Type == MEM_IMAGE && r.State == MEM_COMMIT && r.Protect & PAGE_GUARD == 0 && r.Protect & EXECUTE != 0)
        .then_some(r.AllocationBase as u64)
}

// No loader lock or dynamic function-table callbacks, including after resume. Read
// static .pdata/.xdata through the kernel, checking that each requested span is
// still in the same image mapping. Nothing is dereferenced through a module pointer.
#[cfg(target_arch = "x86_64")]
fn image_read(base: u64, rva: u32, bytes: &mut [u8]) -> Option<()> {
    let at = base.checked_add(u64::from(rva))?;
    let end = at.checked_add(bytes.len() as u64)?;
    let r = region(at)?;
    if r.Type != MEM_IMAGE || r.State != MEM_COMMIT || r.AllocationBase as u64 != base
        || r.Protect & PAGE_GUARD != 0 || end > (r.BaseAddress as u64).checked_add(r.RegionSize as u64)?
    {
        return None;
    }
    read_self(at, bytes).then_some(())
}

struct Stack<'a> { base: u64, bytes: &'a [u8] }
impl Stack<'_> {
    fn word(&self, addr: u64) -> Option<u64> {
        let offset = addr.checked_sub(self.base)? as usize;
        Some(u64::from_le_bytes(self.bytes.get(offset..)?.first_chunk().copied()?))
    }
}

// The Windows CONTEXT ABI requires 16-byte alignment, including when the Rust bindings
// represent its vector fields with an ordinary repr(C) aggregate.
#[repr(C, align(16))]
struct Registers(CONTEXT);
struct Suspended(HANDLE);
impl Drop for Suspended {
    fn drop(&mut self) { unsafe { ResumeThread(self.0) }; }
}

pub(super) fn capture(tid: u64, birth: u64) -> Result<Vec<Option<u64>>, StackError> {
    if tid == platform::current_tid() { return Err(StackError::Unavailable); }
    let tid = u32::try_from(tid).map_err(|_| StackError::Gone)?;
    let raw = unsafe { OpenThread(THREAD_GET_CONTEXT | THREAD_SUSPEND_RESUME | THREAD_SYNCHRONIZE | THREAD_QUERY_LIMITED_INFORMATION, 0, tid) };
    if raw.is_null() { return Err(last_error(raw)); }
    let thread = unsafe { OwnedHandle::from_raw_handle(raw) };
    let raw = thread.as_raw_handle();
    let owner = unsafe { GetProcessIdOfThread(raw) };
    if owner == 0 { return Err(last_error(raw)); }
    if owner != unsafe { GetCurrentProcessId() } || platform::thread_times(raw).ok_or_else(|| last_error(raw))?.0 != birth {
        return Err(StackError::Gone);
    }

    let main = executable_image(capture as *const () as u64).ok_or(StackError::Unavailable)?;
    let mut regs = Registers(unsafe { zeroed() });
    regs.0.ContextFlags = arch::FLAGS;
    let mut bytes = [0; STACK_BYTES];
    if unsafe { SuspendThread(raw) } == u32::MAX { return Err(last_error(raw)); }
    let suspended = Suspended(raw);
    if unsafe { GetThreadContext(raw, &mut regs.0) } == 0 { return Err(last_error(raw)); }
    let (mut pc, sp) = arch::pc_sp(&regs.0);
    let n = region(sp).and_then(|r| {
        // The normal user stack is committed read/write pages. Do not probe adjacent
        // reservations, guards or unusual mappings even when SP is corrupt.
        if r.State != MEM_COMMIT || r.Protect != PAGE_READWRITE { return None; }
        let end = (r.BaseAddress as usize).checked_add(r.RegionSize)?;
        let n = end.checked_sub(sp as usize)?.min(bytes.len());
        (n != 0 && read_self(sp, &mut bytes[..n])).then_some(n)
    }).unwrap_or(0);
    drop(suspended);

    if pc == 0 { return Err(StackError::Unavailable); }
    let stack = Stack { base: sp, bytes: &bytes[..n] };
    let mut walk = arch::Walk::new(&regs.0, &stack, main);
    let mut frames = Vec::with_capacity(MAX_FRAMES);
    for depth in 0..MAX_FRAMES {
        let image = executable_image(pc);
        // Only the main EXE's executable pages may supply an RVA. No stack/register/
        // metadata buffer, DLL address, process path or absolute pointer leaves here.
        frames.push((image == Some(main)).then(|| pc - main));
        let Some(image) = image else { break };
        if depth + 1 == MAX_FRAMES { break; }
        let Some(caller) = walk.caller(pc, image, depth == 0) else { break };
        pc = caller;
    }
    Ok(frames)
}

#[cfg(target_arch = "x86_64")]
mod arch {
    use super::*;
    use pe_unwind_info::x86_64::{
        FunctionEpilogInstruction, InstructionParseError, Register, UnwindInfo, UnwindInfoFlags,
        UnwindOperation, UnwindState, XmmRegister,
    };
    use windows_sys::Win32::System::Diagnostics::Debug::{CONTEXT_CONTROL_AMD64, CONTEXT_INTEGER_AMD64};

    pub(super) const FLAGS: u32 = CONTEXT_CONTROL_AMD64 | CONTEXT_INTEGER_AMD64;
    pub(super) fn pc_sp(c: &CONTEXT) -> (u64, u64) { (c.Rip, c.Rsp) }

    // IMAGE_NT_HEADERS64: signature + 20-byte COFF header + PE32+ optional
    // header. The exception directory is data-directory entry 3. The outer
    // Option distinguishes unreliable metadata from an actual ABI leaf (no row).
    fn runtime_function(base: u64, rva: u32) -> Option<Option<[u32; 3]>> {
        let mut dos = [0; 64];
        image_read(base, 0, &mut dos)?;
        if !dos.starts_with(b"MZ") { return None; }
        let nt = u32::from_le_bytes(dos[60..64].try_into().ok()?);
        let mut hdr = [0; 24 + 112 + 4 * 8];
        image_read(base, nt, &mut hdr)?;
        if !hdr.starts_with(b"PE\0\0\x64\x86") || hdr[24..26] != [0x0b, 0x02]
            || u16::from_le_bytes(hdr[20..22].try_into().ok()?) < 144
            || u32::from_le_bytes(hdr[132..136].try_into().ok()?) < 4
        {
            return None;
        }
        let image_len = u32::from_le_bytes(hdr[80..84].try_into().ok()?);
        let table = u32::from_le_bytes(hdr[160..164].try_into().ok()?);
        let size = u32::from_le_bytes(hdr[164..168].try_into().ok()?);
        // Do not infer static leaf rules for an image with no static table.
        if rva >= image_len || table == 0 || size == 0 || size % 12 != 0
            || table.checked_add(size)? > image_len { return None; }
        let (mut lo, mut hi) = (0, size / 12);
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let mut row = [0; 12];
            image_read(base, table + mid * 12, &mut row)?;
            let begin = u32::from_le_bytes(row[..4].try_into().ok()?);
            let end = u32::from_le_bytes(row[4..8].try_into().ok()?);
            if end <= begin || end > image_len { return None; }
            if rva < begin { hi = mid; }
            else if rva >= end { lo = mid + 1; }
            else { return Some(Some([begin, end, u32::from_le_bytes(row[8..].try_into().ok()?)])); }
        }
        Some(None)
    }

    #[derive(Debug, PartialEq)]
    enum Interrupted { Body, Return, Transition }

    fn interrupted(code: &[u8], fp: Option<Register>, begin: u32, rva: u32, end: u32) -> Interrupted {
        use Interrupted::*;
        // Prefixes (including REX.W FF E0, jmp rax) do not turn a tail jump
        // into a body instruction. Don't infer a body rule when SP may already
        // be restored. A short/near jump can be an ordinary loop, but a jump
        // back to this function's *entry* may be a tail-recursive call.
        let mut i = 0;
        while matches!(code.get(i), Some(0x26 | 0x2e | 0x36 | 0x3e | 0x40..=0x4f | 0x64..=0x67 | 0xf0 | 0xf2 | 0xf3)) {
            i += 1;
        }
        let dest = match &code[i..] {
            [0xc3, ..] => return Return,
            [0xc2 | 0xca | 0xcb, ..] => return Transition,
            [0xff, m, ..] if (m >> 3) & 7 == 4 || (m >> 3) & 7 == 5 => return Transition,
            [0xeb, d, ..] => i64::from(rva) + i as i64 + 2 + i64::from(*d as i8),
            [0xe9, a, b, c, d, ..] => i64::from(rva) + i as i64 + 5 + i64::from(i32::from_le_bytes([*a,*b,*c,*d])),
            _ => return match FunctionEpilogInstruction::parse(code, fp, true) {
                Err(InstructionParseError::InvalidInstruction) => Body,
                _ => Transition,
            },
        };
        if i64::from(begin) < dest && dest < i64::from(end) { Body } else { Transition }
    }

    pub(super) struct Walk<'a> { regs: [u64; 16], stack: &'a Stack<'a>, main: u64 }
    impl<'a> Walk<'a> {
        pub(super) fn new(c: &CONTEXT, stack: &'a Stack<'a>, main: u64) -> Self {
            Self { stack, main, regs: [c.Rax,c.Rcx,c.Rdx,c.Rbx,c.Rsp,c.Rbp,c.Rsi,c.Rdi,c.R8,c.R9,c.R10,c.R11,c.R12,c.R13,c.R14,c.R15] }
        }
        fn pop_pc(&mut self) -> Option<u64> {
            let sp = &mut self.regs[Register::RSP as usize];
            let ra = self.stack.word(*sp)?;
            *sp += 8;
            ra.checked_sub(1) // address within the call, not the next function/line
        }
        pub(super) fn caller(&mut self, pc: u64, image: u64, first: bool) -> Option<u64> {
            let rva = u32::try_from(pc.checked_sub(image)?).ok()?;
            let Some([begin, end, mut info_rva]) = runtime_function(image, rva)? else {
                // Our statically linked EXE doesn't register dynamic functions over
                // its own .text. No static entry there is the PE x64 ABI leaf rule.
                if first && image == self.main { return self.pop_pc(); }
                // A DLL can have dynamic function tables. Don't consult callbacks or
                // assume its body is a leaf. A plain return (or a syscall immediately
                // followed by return) does tell us where the saved return address is.
                let mut op = [0; 3];
                image_read(image, rva, &mut op)?;
                return if first && (op[0] == 0xc3 || op[..2] == [0xf3, 0xc3] || op == [0x0f, 0x05, 0xc3]) {
                    self.pop_pc()
                } else { None };
            };
            // Each unwind record has at most 255 two-byte slots and an optional
            // DWORD-aligned chained RUNTIME_FUNCTION. Cap the chain as well as depth.
            for link in 0..=32 {
                if info_rva & 3 != 0 { return None; }
                let mut data = [0; 4 + 256 * 2 + 12];
                image_read(image, info_rva, &mut data[..4])?;
                let slots = data[2] as usize;
                let trailer = 4 + slots.next_multiple_of(2) * 2;
                let chained = data[0] >> 3 & UnwindInfoFlags::CHAININFO.bits() != 0;
                let len = if chained { trailer + 12 } else { 4 + slots * 2 };
                if len > 4 { image_read(image, info_rva.checked_add(4)?, &mut data[4..len])?; }
                let info = UnwindInfo::parse(&data[..len])?;
                if first && link == 0 {
                    // Unwind codes describe the prologue/body, not a partially executed
                    // epilogue. A return has the ordinary leaf rule. At another possible
                    // epilogue instruction truncate rather than interpret a transient SP.
                    let mut code = [0; 15];
                    let len = code.len().min((end - rva) as usize);
                    let code = &mut code[..len];
                    image_read(image, rva, code)?;
                    match interrupted(code, info.frame_register(), begin, rva, end) {
                        Interrupted::Body => (),
                        Interrupted::Return => return self.pop_pc(),
                        Interrupted::Transition => return None,
                    }
                }
                for (offset, op) in info.unwind_operations() {
                    if link == 0 && u32::from(offset) > rva - begin { continue; }
                    match op {
                        UnwindOperation::ReadXMM(..) => continue, // never an address register
                        UnwindOperation::PopMachineFrame { .. } => return None, // interrupt PC, not a call
                        UnwindOperation::RestoreSPFromFP | UnwindOperation::ReadNonVolatile(..) => {
                            if let Some(reg) = info.frame_register() {
                                // May be arbitrary if interrupted before FP was established.
                                let addr = self.read_register(reg).checked_sub(u64::from(info.frame_register_offset()))?;
                                self.stack.word(addr)?;
                            }
                        }
                        _ => (),
                    }
                    let _ = info.resolve_operation(self, &op)?;
                }
                if !chained { return self.pop_pc(); }
                info_rva = u32::from_le_bytes(data[trailer+8..trailer+12].try_into().ok()?);
            }
            None
        }
    }
    impl UnwindState for Walk<'_> {
        fn read_register(&mut self, r: Register) -> u64 { self.regs[r as usize] }
        fn write_register(&mut self, r: Register, value: u64) { self.regs[r as usize] = value; }
        fn read_stack(&mut self, addr: u64) -> Option<u64> { self.stack.word(addr) }
        fn write_xmm_register(&mut self, _: XmmRegister, _: u128) { /* not an address register */ }
    }

    #[test]
    fn partial_epilog_does_not_reapply_stack_allocation() {
        let state = |ip: &[u8]| interrupted(ip, None, 0x1000, 0x1010, 0x1100);
        assert_eq!(state(&[0x48, 0xff, 0xe0]), Interrupted::Transition);
        assert_eq!(state(&[0xf2, 0x48, 0xff, 0x25, 0, 0, 0, 0]), Interrupted::Transition);
        assert_eq!(state(&[0xeb, 0xee]), Interrupted::Transition); // function entry
        assert_eq!(state(&[0xeb, 0xfe]), Interrupted::Body); // jump to self, inside body
        assert_eq!(state(&[0xf3, 0xc3]), Interrupted::Return);
    }
}

#[cfg(target_arch = "aarch64")]
mod arch {
    use super::*;
    use windows_sys::Win32::System::Diagnostics::Debug::{CONTEXT_CONTROL_ARM64, CONTEXT_INTEGER_ARM64};
    pub(super) const FLAGS: u32 = CONTEXT_CONTROL_ARM64 | CONTEXT_INTEGER_ARM64;
    pub(super) fn pc_sp(c: &CONTEXT) -> (u64, u64) { (c.Pc, c.Sp) }

    pub(super) struct Walk<'a> { stack: &'a Stack<'a>, fp: u64 }
    impl<'a> Walk<'a> {
        pub(super) fn new(c: &CONTEXT, stack: &'a Stack<'a>, _: u64) -> Self {
            let r = unsafe { c.Anonymous.Anonymous };
            Self { stack, fp: r.Fp }
        }
        pub(super) fn caller(&mut self, _: u64, _: u64, _: bool) -> Option<u64> {
            // Saved x30 in a Windows ABI x29 record is a real return PC but not
            // necessarily the immediate caller (leaf, partial prologue/epilogue,
            // omitted FP). Windows ARM64 reports mark every link as possibly gapped.
            if self.fp & 7 != 0 { return None; }
            let next = self.stack.word(self.fp)?;
            let mut ra = self.stack.word(self.fp.checked_add(8)?)?;
            self.fp = if next > self.fp { next } else { 0 };
            // XPACLRI strips instruction PAC in x30, and is a HINT (NOP) on pre-PAC CPUs.
            unsafe { std::arch::asm!("hint #7", inout("x30") ra, options(nomem, nostack, preserves_flags)) };
            if ra & 3 != 0 { return None; }
            ra.checked_sub(4) // fixed-width BL/BLR call instruction
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ptr::{null, null_mut};
    use std::sync::atomic::{AtomicU64, Ordering};
    use windows_sys::Win32::System::Diagnostics::Debug::RtlLookupFunctionEntry;
    use windows_sys::Win32::System::Threading::{CreateEventW, SetEvent, SignalObjectAndWait};

    fn event() -> OwnedHandle {
        let h = unsafe { CreateEventW(null(), 1, 0, null()) };
        assert!(!h.is_null());
        unsafe { OwnedHandle::from_raw_handle(h) }
    }
    #[inline(never)]
    fn inner(ready: HANDLE, release: HANDLE) -> u32 {
        // The sampler can't race entry into this call chain. The timeout also
        // lets a broken test unwind its scope instead of stranding the worker.
        std::hint::black_box(unsafe { SignalObjectAndWait(ready, release, 10_000, 0) }).wrapping_add(3)
    }
    #[inline(never)]
    fn middle(ready: HANDLE, release: HANDLE) -> u32 {
        std::hint::black_box(inner(ready, release)).wrapping_add(1)
    }
    #[inline(never)]
    fn outer(ready: HANDLE, release: HANDLE) -> u32 {
        std::hint::black_box(middle(ready, release)).wrapping_add(2)
    }
    fn function(pc: u64) -> usize {
        // Equality of actual PE runtime-function entries; no guessed lengths,
        // nearby-address tolerance, PDB download or symbol DLL in this test.
        let mut base = 0;
        unsafe { RtlLookupFunctionEntry(pc as _, &mut base, null_mut()) as usize }
    }

    #[test]
    fn captures_known_callers_on_the_measured_thread() {
        let (ready, release) = (event(), event());
        let tid = AtomicU64::new(0);
        std::thread::scope(|scope| {
            let worker = scope.spawn(|| {
                tid.store(platform::current_tid(), Ordering::Release);
                outer(ready.as_raw_handle(), release.as_raw_handle())
            });
            assert_eq!(unsafe { WaitForSingleObject(ready.as_raw_handle(), 10_000) }, WAIT_OBJECT_0);
            let tid = tid.load(Ordering::Acquire);
            let mut rows = Vec::new();
            platform::snapshot(&mut rows).unwrap();
            let birth = rows.iter().find(|r| r.tid == tid).unwrap().birth;
            let stale = capture(tid, birth ^ 1);
            let frames = capture(tid, birth);
            unsafe { SetEvent(release.as_raw_handle()) };
            assert_eq!(worker.join().unwrap(), WAIT_OBJECT_0 + 6);
            assert!(matches!(stale, Err(StackError::Gone)));
            let frames = frames.unwrap();
            let main = executable_image(capture as *const () as u64).unwrap();
            let mut functions = frames.iter().flatten().map(|rva| function(main + rva));
            for caller in [middle as *const (), outer as *const ()] {
                let expected = function(caller as u64);
                assert_ne!(expected, 0);
                assert!(functions.any(|entry| entry == expected), "missing caller in {frames:x?}");
            }
        });
    }
}
