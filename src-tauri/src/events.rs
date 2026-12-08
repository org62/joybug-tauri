use crate::state::{DebugEventInfo, SerializableThreadContext, SerializableX86ThreadContext};

#[cfg(target_arch = "x86_64")]
use crate::state::Serializablex64ThreadContext;

#[cfg(target_arch = "aarch64")]
use crate::state::SerializableArm64ThreadContext;

pub fn convert_raw_context_to_serializable(
    raw_context: joybug_core::protocol::ThreadContext,
) -> SerializableThreadContext {
    match raw_context {
        // A WOW64 (32-bit x86) thread — the same shape on x64 and ARM64 hosts.
        joybug_core::protocol::ThreadContext::Wow64RawContext(ctx) => {
            // ExtendedRegisters is the 512-byte FXSAVE image; XMM0-7 start at
            // byte 160, 16 bytes each, little-endian (low quadword first).
            let xmm = |i: usize| -> String {
                let base = 160 + i * 16;
                let lo = u64::from_le_bytes(ctx.ExtendedRegisters[base..base + 8].try_into().unwrap());
                let hi = u64::from_le_bytes(ctx.ExtendedRegisters[base + 8..base + 16].try_into().unwrap());
                format!("0x{:016x}{:016x}", hi, lo)
            };
            SerializableThreadContext::X86(SerializableX86ThreadContext {
                eax: format!("{:#010x}", ctx.Eax),
                ebx: format!("{:#010x}", ctx.Ebx),
                ecx: format!("{:#010x}", ctx.Ecx),
                edx: format!("{:#010x}", ctx.Edx),
                esi: format!("{:#010x}", ctx.Esi),
                edi: format!("{:#010x}", ctx.Edi),
                ebp: format!("{:#010x}", ctx.Ebp),
                esp: format!("{:#010x}", ctx.Esp),
                eip: format!("{:#010x}", ctx.Eip),
                eflags: format!("{:#010x}", ctx.EFlags),
                cs: format!("{:#06x}", ctx.SegCs),
                ds: format!("{:#06x}", ctx.SegDs),
                es: format!("{:#06x}", ctx.SegEs),
                fs: format!("{:#06x}", ctx.SegFs),
                gs: format!("{:#06x}", ctx.SegGs),
                ss: format!("{:#06x}", ctx.SegSs),
                xmm0: xmm(0), xmm1: xmm(1), xmm2: xmm(2), xmm3: xmm(3),
                xmm4: xmm(4), xmm5: xmm(5), xmm6: xmm(6), xmm7: xmm(7),
                dr0: format!("{:#010x}", ctx.Dr0),
                dr1: format!("{:#010x}", ctx.Dr1),
                dr2: format!("{:#010x}", ctx.Dr2),
                dr3: format!("{:#010x}", ctx.Dr3),
                dr6: format!("{:#010x}", ctx.Dr6),
                dr7: format!("{:#010x}", ctx.Dr7),
            })
        }
        joybug_core::protocol::ThreadContext::Win32RawContext(ctx) => {
            // Check target architecture at compile time
            #[cfg(target_arch = "x86_64")]
            {
                // x64 architecture - access x64 registers.
                // XMM registers live in the anonymous CONTEXT union as `M128A`
                // ({ Low: u64, High: i64 }, packed) — copy each out before reading
                // its fields, then format high:low as a 128-bit hex value.
                macro_rules! xmm {
                    ($name:ident) => {{
                        let m = unsafe { ctx.Anonymous.Anonymous.$name };
                        format!("0x{:016x}{:016x}", m.High as u64, m.Low)
                    }};
                }
                SerializableThreadContext::X64(Serializablex64ThreadContext {
                    rax: format!("{:#018x}", ctx.Rax),
                    rbx: format!("{:#018x}", ctx.Rbx),
                    rcx: format!("{:#018x}", ctx.Rcx),
                    rdx: format!("{:#018x}", ctx.Rdx),
                    rsi: format!("{:#018x}", ctx.Rsi),
                    rdi: format!("{:#018x}", ctx.Rdi),
                    rbp: format!("{:#018x}", ctx.Rbp),
                    rsp: format!("{:#018x}", ctx.Rsp),
                    rip: format!("{:#018x}", ctx.Rip),
                    r8: format!("{:#018x}", ctx.R8),
                    r9: format!("{:#018x}", ctx.R9),
                    r10: format!("{:#018x}", ctx.R10),
                    r11: format!("{:#018x}", ctx.R11),
                    r12: format!("{:#018x}", ctx.R12),
                    r13: format!("{:#018x}", ctx.R13),
                    r14: format!("{:#018x}", ctx.R14),
                    r15: format!("{:#018x}", ctx.R15),
                    eflags: format!("{:#010x}", ctx.EFlags),
                    xmm0: xmm!(Xmm0), xmm1: xmm!(Xmm1), xmm2: xmm!(Xmm2), xmm3: xmm!(Xmm3),
                    xmm4: xmm!(Xmm4), xmm5: xmm!(Xmm5), xmm6: xmm!(Xmm6), xmm7: xmm!(Xmm7),
                    xmm8: xmm!(Xmm8), xmm9: xmm!(Xmm9), xmm10: xmm!(Xmm10), xmm11: xmm!(Xmm11),
                    xmm12: xmm!(Xmm12), xmm13: xmm!(Xmm13), xmm14: xmm!(Xmm14), xmm15: xmm!(Xmm15),
                    dr0: format!("{:#018x}", ctx.Dr0),
                    dr1: format!("{:#018x}", ctx.Dr1),
                    dr2: format!("{:#018x}", ctx.Dr2),
                    dr3: format!("{:#018x}", ctx.Dr3),
                    dr6: format!("{:#018x}", ctx.Dr6),
                    dr7: format!("{:#018x}", ctx.Dr7),
                })
            }
            
            #[cfg(target_arch = "aarch64")]
            {
                // ARM64 architecture - access ARM64 registers through Anonymous union
                // 128-bit NEON vector register V<n> as high64|low64 hex (XMM layout).
                macro_rules! neon {
                    ($i:expr) => {{
                        let v = ctx.V[$i].Anonymous;
                        format!("0x{:016x}{:016x}", v.High as u64, v.Low)
                    }};
                }
                unsafe {
                    SerializableThreadContext::Arm64(SerializableArm64ThreadContext {
                        // ARM64 CONTEXT struct has X0-X30 registers accessed via Anonymous.X array
                        x0: format!("{:#018x}", ctx.Anonymous.X[0]),
                        x1: format!("{:#018x}", ctx.Anonymous.X[1]),
                        x2: format!("{:#018x}", ctx.Anonymous.X[2]),
                        x3: format!("{:#018x}", ctx.Anonymous.X[3]),
                        x4: format!("{:#018x}", ctx.Anonymous.X[4]),
                        x5: format!("{:#018x}", ctx.Anonymous.X[5]),
                        x6: format!("{:#018x}", ctx.Anonymous.X[6]),
                        x7: format!("{:#018x}", ctx.Anonymous.X[7]),
                        x8: format!("{:#018x}", ctx.Anonymous.X[8]),
                        x9: format!("{:#018x}", ctx.Anonymous.X[9]),
                        x10: format!("{:#018x}", ctx.Anonymous.X[10]),
                        x11: format!("{:#018x}", ctx.Anonymous.X[11]),
                        x12: format!("{:#018x}", ctx.Anonymous.X[12]),
                        x13: format!("{:#018x}", ctx.Anonymous.X[13]),
                        x14: format!("{:#018x}", ctx.Anonymous.X[14]),
                        x15: format!("{:#018x}", ctx.Anonymous.X[15]),
                        x16: format!("{:#018x}", ctx.Anonymous.X[16]),
                        x17: format!("{:#018x}", ctx.Anonymous.X[17]),
                        x18: format!("{:#018x}", ctx.Anonymous.X[18]),
                        x19: format!("{:#018x}", ctx.Anonymous.X[19]),
                        x20: format!("{:#018x}", ctx.Anonymous.X[20]),
                        x21: format!("{:#018x}", ctx.Anonymous.X[21]),
                        x22: format!("{:#018x}", ctx.Anonymous.X[22]),
                        x23: format!("{:#018x}", ctx.Anonymous.X[23]),
                        x24: format!("{:#018x}", ctx.Anonymous.X[24]),
                        x25: format!("{:#018x}", ctx.Anonymous.X[25]),
                        x26: format!("{:#018x}", ctx.Anonymous.X[26]),
                        x27: format!("{:#018x}", ctx.Anonymous.X[27]),
                        x28: format!("{:#018x}", ctx.Anonymous.X[28]),
                        x29: format!("{:#018x}", ctx.Anonymous.X[29]),  // Frame Pointer
                        x30: format!("{:#018x}", ctx.Anonymous.X[30]),  // Link Register
                        sp: format!("{:#018x}", ctx.Sp),
                        pc: format!("{:#018x}", ctx.Pc),
                        cpsr: format!("{:#010x}", ctx.Cpsr),
                        // V0-V31: high 64 bits then low 64, matching the x64 XMM
                        // string layout the frontend lane decoder consumes.
                        v0: neon!(0), v1: neon!(1), v2: neon!(2), v3: neon!(3),
                        v4: neon!(4), v5: neon!(5), v6: neon!(6), v7: neon!(7),
                        v8: neon!(8), v9: neon!(9), v10: neon!(10), v11: neon!(11),
                        v12: neon!(12), v13: neon!(13), v14: neon!(14), v15: neon!(15),
                        v16: neon!(16), v17: neon!(17), v18: neon!(18), v19: neon!(19),
                        v20: neon!(20), v21: neon!(21), v22: neon!(22), v23: neon!(23),
                        v24: neon!(24), v25: neon!(25), v26: neon!(26), v27: neon!(27),
                        v28: neon!(28), v29: neon!(29), v30: neon!(30), v31: neon!(31),
                        fpcr: format!("{:#010x}", ctx.Fpcr),
                        fpsr: format!("{:#010x}", ctx.Fpsr),
                    })
                }
            }
            
            #[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
            {
                // Fallback for unsupported architectures
                compile_error!("Unsupported target architecture. Only x86_64 and aarch64 are supported.");
            }
        }
    }
}

pub fn debug_event_to_info(event: &joybug_core::protocol_io::DebugEvent) -> DebugEventInfo {
    use joybug_core::protocol_io::DebugEvent;

    let can_pass_exception = event.can_pass_exception();
    match event {
        DebugEvent::InitialBreakpoint { pid, tid, address, .. } => DebugEventInfo {
            event_type: "InitialBreakpoint".to_string(),
            process_id: *pid,
            thread_id: *tid,
            details: format!(
                "Initial breakpoint hit: PID={}, TID={}, Address=0x{:X}",
                pid, tid, address
            ),
            can_continue: true,
            can_pass_exception,
            address: Some(*address),
            context: None,
            exception_code: None,
            exception_first_chance: None,
            exception: None,
        },
        DebugEvent::SingleShotBreakpoint { pid, tid, address } => DebugEventInfo {
            event_type: "SingleShotBreakpoint".to_string(),
            process_id: *pid,
            thread_id: *tid,
            details: format!(
                "Single shot breakpoint hit: PID={}, TID={}, Address=0x{:X}",
                pid, tid, address
            ),
            can_continue: true,
            can_pass_exception,
            address: Some(*address),
            context: None,
            exception_code: None,
            exception_first_chance: None,
            exception: None,
        },
        DebugEvent::ProcessCreated {
            pid,
            tid,
            image_file_name,
            base_of_image,
            size_of_image,
            ..
        } => DebugEventInfo {
            event_type: "ProcessCreated".to_string(),
            process_id: *pid,
            thread_id: *tid,
            details: format!(
                "Process created: PID={}, TID={}, Image={}, Base=0x{:X}, Size={}",
                pid,
                tid,
                image_file_name.as_deref().unwrap_or("Unknown"),
                base_of_image,
                size_of_image
                    .map(|s| format!("0x{:X}", s))
                    .unwrap_or_else(|| "Unknown".to_string())
            ),
            can_continue: true,
            can_pass_exception,
            address: None,
            context: None,
            exception_code: None,
            exception_first_chance: None,
            exception: None,
        },
        DebugEvent::ProcessDetached { pid, tid, reason } => DebugEventInfo {
            event_type: "ProcessDetached".to_string(),
            process_id: *pid,
            thread_id: *tid,
            details: format!("Detached from PID {pid}: {reason}"),
            can_continue: false,
            can_pass_exception,
            address: None,
            context: None,
            exception_code: None,
            exception_first_chance: None,
            exception: None,
        },
        DebugEvent::ProcessExited { pid, tid, exit_code } => DebugEventInfo {
            event_type: "ProcessExited".to_string(),
            process_id: *pid,
            thread_id: *tid,
            // Exit codes are routinely status codes (0xC0000005 &c.), so lead with hex.
            details: {
                let mut details = format!("Process exited: PID={}, Exit Code=0x{:X} ({})", pid, exit_code, exit_code);
                if let Some(failure) = joybug_core::formatting::loader_failure(*exit_code) {
                    details.push_str(": ");
                    details.push_str(failure);
                }
                details
            },
            // Resumable in the sense the UI cares about: when the session pauses on
            // this event, Go/Stop is what releases the zombie and ends the run.
            can_continue: true,
            can_pass_exception,
            address: None,
            context: None,
            exception_code: None,
            exception_first_chance: None,
            exception: None,
        },
        DebugEvent::ThreadCreated {
            pid,
            tid,
            start_address,
            pause_requested,
        } => DebugEventInfo {
            event_type: "ThreadCreated".to_string(),
            process_id: *pid,
            thread_id: *tid,
            details: if *pause_requested {
                format!("Pause requested: PID={pid}, TID={tid}")
            } else {
                format!("Thread created: PID={pid}, TID={tid}, Start Address=0x{start_address:X}")
            },
            can_continue: true,
            can_pass_exception,
            address: (!pause_requested).then_some(*start_address),
            context: None,
            exception_code: None,
            exception_first_chance: None,
            exception: None,
        },
        DebugEvent::ThreadExited {
            pid,
            tid,
            exit_code,
        } => DebugEventInfo {
            event_type: "ThreadExited".to_string(),
            process_id: *pid,
            thread_id: *tid,
            details: format!(
                "Thread exited: PID={}, TID={}, Exit Code={}",
                pid, tid, exit_code
            ),
            can_continue: true,
            can_pass_exception,
            address: None,
            context: None,
            exception_code: None,
            exception_first_chance: None,
            exception: None,
        },
        DebugEvent::DllLoaded {
            pid,
            tid,
            dll_name,
            base_of_dll,
            size_of_dll,
        } => DebugEventInfo {
            event_type: "DllLoaded".to_string(),
            process_id: *pid,
            thread_id: *tid,
            details: format!(
                "DLL loaded: PID={}, TID={}, Name={}, Base=0x{:X}, Size={}",
                pid,
                tid,
                dll_name.as_deref().unwrap_or("Unknown"),
                base_of_dll,
                size_of_dll
                    .map(|s| format!("0x{:X}", s))
                    .unwrap_or_else(|| "Unknown".to_string())
            ),
            can_continue: true,
            can_pass_exception,
            address: None,
            context: None,
            exception_code: None,
            exception_first_chance: None,
            exception: None,
        },
        DebugEvent::DllUnloaded {
            pid,
            tid,
            base_of_dll,
        } => DebugEventInfo {
            event_type: "DllUnloaded".to_string(),
            process_id: *pid,
            thread_id: *tid,
            details: format!(
                "DLL unloaded: PID={}, TID={}, Base=0x{:X}",
                pid, tid, base_of_dll
            ),
            can_continue: true,
            can_pass_exception,
            address: None,
            context: None,
            exception_code: None,
            exception_first_chance: None,
            exception: None,
        },
        DebugEvent::Breakpoint { pid, tid, address } => DebugEventInfo {
            event_type: "Breakpoint".to_string(),
            process_id: *pid,
            thread_id: *tid,
            details: format!(
                "Breakpoint hit: PID={}, TID={}, Address=0x{:X}",
                pid, tid, address
            ),
            can_continue: true,
            can_pass_exception,
            address: Some(*address),
            context: None,
            exception_code: None,
            exception_first_chance: None,
            exception: None,
        },
        DebugEvent::HardwareBreakpoint { pid, tid, address, dr_index, bp_type } => {
            // For Execute HW breakpoints, the address is the instruction address (= RIP).
            // For Write/ReadWrite HW breakpoints, the address is the *data* address that
            // was accessed, not the instruction pointer.  Leave address as None so the
            // frontend falls back to RIP from the thread context.
            let is_execute = *bp_type == joybug_core::protocol::HardwareBreakpointType::Execute;
            DebugEventInfo {
                event_type: "HardwareBreakpoint".to_string(),
                process_id: *pid,
                thread_id: *tid,
                details: format!(
                    "Hardware breakpoint hit: PID={}, TID={}, Address=0x{:X}, DR{}, Type={:?}",
                    pid, tid, address, dr_index, bp_type
                ),
                can_continue: true,
                can_pass_exception,
                address: if is_execute { Some(*address) } else { None },
                context: None,
                exception_code: None,
                exception_first_chance: None,
                exception: None,
            }
        }
        DebugEvent::Exception {
            pid,
            tid,
            code,
            address,
            first_chance,
            ..
        } => DebugEventInfo {
            event_type: "Exception".to_string(),
            process_id: *pid,
            thread_id: *tid,
            details: format!(
                "Exception occurred: PID={}, TID={}, Code=0x{:x}, Address=0x{:x}, First Chance={}",
                pid, tid, code, address, first_chance
            ),
            can_continue: true,
            can_pass_exception,
            address: Some(*address),
            context: None,
            exception_code: Some(*code),
            exception_first_chance: Some(*first_chance),
            exception: None,
        },
        DebugEvent::Output { pid, tid, output } => DebugEventInfo {
            event_type: "Output".to_string(),
            process_id: *pid,
            thread_id: *tid,
            details: format!("Debug output: PID={}, TID={}, Output={}", pid, tid, output),
            can_continue: true,
            can_pass_exception,
            address: None,
            context: None,
            exception_code: None,
            exception_first_chance: None,
            exception: None,
        },
        DebugEvent::RipEvent {
            pid,
            tid,
            error,
            event_type,
        } => DebugEventInfo {
            event_type: "RipEvent".to_string(),
            process_id: *pid,
            thread_id: *tid,
            details: format!(
                "RIP event: PID={}, TID={}, Error={}, Type={}",
                pid, tid, error, event_type
            ),
            can_continue: true,
            can_pass_exception,
            address: None,
            context: None,
            exception_code: None,
            exception_first_chance: None,
            exception: None,
        },
        DebugEvent::StepComplete {
            pid,
            tid,
            kind,
            address,
        } => DebugEventInfo {
            event_type: "StepComplete".to_string(),
            process_id: *pid,
            thread_id: *tid,
            details: format!(
                "Step complete: PID={}, TID={}, Kind={:?}, Address=0x{:X}",
                pid, tid, kind, address
            ),
            can_continue: true,
            can_pass_exception,
            address: Some(*address),
            context: None,
            exception_code: None,
            exception_first_chance: None,
            exception: None,
        },
        DebugEvent::StepFailed { pid, tid, kind, message } => DebugEventInfo {
            event_type: "StepFailed".to_string(),
            process_id: *pid,
            thread_id: *tid,
            details: format!(
                "Step failed: PID={}, TID={}, Kind={:?}, Message={}",
                pid, tid, kind, message
            ),
            can_continue: false,
            can_pass_exception,
            address: None,
            context: None,
            exception_code: None,
            exception_first_chance: None,
            exception: None,
        },
        DebugEvent::Unknown { pid, tid, debug_event_code, ref error } => DebugEventInfo {
            event_type: "Unknown".to_string(),
            process_id: *pid,
            thread_id: *tid,
            details: format!("Unknown debug event (code={}): {}", debug_event_code, error),
            can_continue: true,
            can_pass_exception,
            address: None,
            context: None,
            exception_code: None,
            exception_first_chance: None,
            exception: None,
        },
    }
} 