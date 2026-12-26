use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{mpsc, Arc, Mutex};
use crate::bookmark_store::hex;
use crate::session::types::QueuedCommand;

/// User intent, independent of any image or address the debugger has seen.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ModuleBreakpointTarget {
    Symbol { name: String },
    Rva { hex: String },
}

impl std::fmt::Display for ModuleBreakpointTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Symbol { name } => f.write_str(name),
            Self::Rva { hex } => f.write_str(hex),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BreakpointInfo {
    pub id: String,              // UUID
    pub address: u64,            // current resolved absolute address (0 if unresolved)
    pub module_name: String,     // requested selector, or legacy module short name
    pub module_offset: u64,      // last resolved RVA for a module target
    pub name: Option<String>,    // user-assigned label
    pub group: Option<String>,   // group name
    pub symbol: Option<String>,  // resolved symbol e.g. "kernel32!CreateFileW+0x10"
    pub enabled: bool,           // user toggle
    pub is_active: bool,         // currently set in debuggee
    #[serde(default = "default_bp_kind")]
    pub bp_kind: String,           // "software" | "hardware" | "watchpoint"
    #[serde(default)]
    pub hw_type: Option<String>,   // "Execute" | "Write" | "ReadWrite"
    #[serde(default)]
    pub hw_size: Option<u8>,       // 1, 2, 4, 8
    #[serde(default)]
    pub source_file: Option<String>, // resolved source file (display only)
    #[serde(default)]
    pub source_line: Option<u32>,    // resolved source line (display only)
    /// Auto-planted (module entry / TLS callback) breakpoint driven by a settings
    /// toggle. Not persisted to disk — regenerated per run on module load.
    #[serde(default)]
    pub auto: bool,
    /// One-shot breakpoint: armed via `set_single_shot_breakpoint_at`; the server
    /// auto-removes it on first hit (we drop the row when the hit event arrives).
    /// Session-only — never persisted to disk.
    #[serde(default)]
    pub single_shot: bool,
    /// Identity ("size:mtime_ns") of the module's on-disk file when this
    /// breakpoint was created/armed. A rebuilt binary changes it, meaning the
    /// stored RVA may land mid-instruction — such breakpoints are auto-disabled
    /// on reapply instead of being armed at a wrong location. None when the
    /// file wasn't inspectable (remote target, pre-existing entries).
    #[serde(default)]
    pub module_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub module_target: Option<ModuleBreakpointTarget>,
    /// A live binding diagnostic, never written to the breakpoint store.
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub binding_error: Option<String>,
    /// Server mapping identity for guarded software trap removal.
    #[serde(skip)]
    pub(crate) trap_mapping: Option<(u64, u64)>,
}

fn default_bp_kind() -> String {
    "software".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PatchInfo {
    pub id: String,                    // UUID
    pub address: u64,                  // resolved absolute address (0 if unresolved)
    pub module_name: String,           // lowercase module short name
    pub module_offset: u64,            // RVA within module
    pub original_bytes: Vec<u8>,       // saved for undo
    pub patched_bytes: Vec<u8>,        // assembled result
    pub assembly_text: String,         // what the user typed
    pub original_disassembly: String,  // "mov eax, ebx" — for display
    pub enabled: bool,                 // user toggle
    pub is_applied: bool,              // currently written in debuggee
    #[serde(default)]
    pub group: Option<String>,         // group name
}

/// A manually loaded debug file, remembered for the exact image path across
/// target restarts. Legacy basename-only rows can be replayed only with validation.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SymbolOverrideInfo {
    pub module_name: String, // lowercased module short name (incl. extension)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub module_path: Option<String>,
    pub pdb_path: String,    // user-chosen PDB file path
    pub force: bool,         // loaded despite a GUID/age mismatch ("Load anyway")
}

/// A target's persisted bookmark definition. Its UUID survives reloads and
/// identifies the definition when merging a portable bookmark file.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BookmarkInfo {
    pub id: String,
    pub kind: String,                        // "value" | "pointer" | "code" | "expression"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expression: Option<String>,
    // Base address: module-relative preferred, raw fallback (like pins/breakpoints).
    pub module_name: Option<String>,         // module stem
    pub module_offset: Option<u64>,          // RVA within module
    pub raw_address: Option<String>,         // "0x..." when not in a module
    // Metadata
    pub name: Option<String>,                // user label
    pub comment: Option<String>,             // user comment (esp. "code" kind)
    pub group: Option<String>,               // group name
    pub value_type: Option<String>,          // "U8".."F64" for value/pointer kinds
    // Pointer-chain kind
    #[serde(default)]
    pub pointer_offsets: Option<Vec<u64>>,   // chain offsets (base -> target)
    #[serde(default)]
    pub base_symbol: Option<String>,         // "module!sym+0x10" (display only)
    // Code kind
    #[serde(default)]
    pub asm_text: Option<String>,            // snapshot of the instruction line
    // Lock / freeze (server-side)
    #[serde(default)]
    pub locked: bool,
    #[serde(default)]
    pub locked_value: Option<String>,        // value kept frozen while locked
    // Runtime only: server-side freeze handle while locked (not persisted).
    #[serde(skip, default)]
    pub freeze_id: Option<u64>,
}

/// Frontend-facing bookmark with live resolution data. Sent in the session
/// snapshot and in `bookmarks-updated` events.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResolvedBookmark {
    pub id: String,
    pub kind: String,
    #[serde(default)]
    pub expression: Option<String>,
    pub module_name: Option<String>,
    pub module_offset: Option<String>,
    pub raw_address: Option<String>,
    pub name: Option<String>,
    pub comment: Option<String>,
    pub group: Option<String>,
    pub value_type: Option<String>,
    pub pointer_offsets: Option<Vec<String>>,
    pub base_symbol: Option<String>,
    pub asm_text: Option<String>,
    pub locked: bool,
    pub resolved_address: String,            // "0x.." | "mod+0x.." | ""
    pub is_resolved: bool,
    pub current_value: Option<String>,       // live read + formatted (None until refreshed)
}

/// Resolve a bookmark's static base address from the loaded modules (no pointer
/// chain following — that needs a live client). Shared by the initial snapshot
/// (`to_resolved_static`) and the live emit path in `session::bookmarks`.
pub(crate) fn bookmark_static_address(
    bm: &BookmarkInfo,
    modules: &[joybug_core::protocol_io::ModuleInfo],
    names: crate::session::helpers::ModuleNames,
) -> Option<u64> {
    if bm.kind == "expression" {
        return None;
    }
    if let (Some(name), Some(offset)) = (&bm.module_name, bm.module_offset) {
        // Bookmarks store the module stem (no extension); match on that.
        modules
            .iter()
            .find(|m| names.equal(names.stem(&m.name), name))
            .and_then(|m| m.base.checked_add(offset))
    } else if let Some(raw) = &bm.raw_address {
        u64::from_str_radix(raw.trim_start_matches("0x").trim_start_matches("0X"), 16).ok()
    } else {
        None
    }
}

impl ResolvedBookmark {
    /// Build a `ResolvedBookmark` from its source bookmark, the resolved absolute
    /// address (if any), and an optional live value. Single source of truth for
    /// the field mapping and the `resolved_address` fallback formatting.
    pub(crate) fn build(
        bm: &BookmarkInfo,
        addr: Option<u64>,
        current_value: Option<String>,
    ) -> Self {
        let resolved_address = match addr {
            Some(a) => hex(a),
            None => match (&bm.module_name, bm.module_offset) {
                (Some(n), Some(off)) => format!("{}+0x{:X}", n, off),
                _ => bm.raw_address.clone().unwrap_or_default(),
            },
        };
        ResolvedBookmark {
            id: bm.id.clone(),
            kind: bm.kind.clone(),
            expression: bm.expression.clone(),
            module_name: bm.module_name.clone(),
            module_offset: bm.module_offset.map(hex),
            raw_address: bm.raw_address.clone(),
            name: bm.name.clone(),
            comment: bm.comment.clone(),
            group: bm.group.clone(),
            value_type: bm.value_type.clone(),
            pointer_offsets: bm.pointer_offsets.as_ref().map(|offsets| offsets.iter().copied().map(hex).collect()),
            base_symbol: bm.base_symbol.clone(),
            asm_text: bm.asm_text.clone(),
            locked: bm.locked,
            resolved_address,
            is_resolved: addr.is_some(),
            current_value,
        }
    }
}

impl BookmarkInfo {
    /// Build a snapshot ResolvedBookmark using only the module list (no memory
    /// reads). Value-kind addresses resolve here; pointer chains resolve later on
    /// a live refresh.
    pub(crate) fn to_resolved_static(&self, state: &SessionStateUI) -> ResolvedBookmark {
        // Pointer bookmarks need a live chain walk, so they aren't "resolved" here.
        let resolved = if self.kind == "pointer" {
            None
        } else {
            bookmark_static_address(self, &state.modules, state.module_names())
        };
        ResolvedBookmark::build(self, resolved, None)
    }
}

/// A host folder mounted into the Windows Sandbox guest. Wire shape shared with
/// the frontend (`SandboxLaunchConfig`); serde field names must stay in sync.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SandboxMount {
    pub host_path: String,
    /// Mount read-only (the default for the debuggee's own image and data).
    pub read_only: bool,
}

/// What the in-guest ETW tracer records. The backend turns this into the
/// tracer's `--capture` flag (`sandbox::etw_capture_ops`). Wire shape shared
/// with the frontend (`EtwCaptureConfig`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct EtwCapture {
    /// Explicit per-operation token set (rich configurator), e.g.
    /// `["file.create","registry.set_value"]`. Empty ⇒ the tracer's built-in
    /// default set (`joybug_core::sandbox::DEFAULT_OPS`).
    #[serde(default)]
    pub ops: Vec<String>,
}

/// Session-level ETW config, independent of the sandbox. Its presence on a
/// session (`SessionStateUI::etw`) means "collect ETW for this target" — used for
/// HOST ETW (a locally-debugged target, or a standalone ETW-only observer). The
/// sandbox path nests the same type inside `SandboxSettings` (gated by its
/// `collect_etw` flag). Wire shape shared with the frontend (`EtwConfig`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct EtwConfig {
    /// What the tracer records (same shape the sandbox uses).
    #[serde(default)]
    pub capture: EtwCapture,
    /// Collect callstacks on recorded events (heavier; off by default).
    #[serde(default)]
    pub callstacks: bool,
}

/// Configuration for a session that launches/debugs its target inside a Windows
/// Sandbox. Presence of this on a session (`SessionStateUI::sandbox`) selects the
/// sandbox run mode. Deserialized from the `sandbox` argument of
/// `create_debug_session` / `update_debug_session`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SandboxSettings {
    /// Host folders staged/mapped into the guest.
    pub mounts: Vec<SandboxMount>,
    /// Guest memory in MB.
    pub memory_mb: u32,
    /// Run the ETW collector against the target process tree.
    pub collect_etw: bool,
    /// When true, attach the joybug debugger to the target (breakpoints, stepping,
    /// memory). When false, "just run" the target in the sandbox without a
    /// debugger — the ETW tracer launches and observes it (a safe detonation).
    #[serde(default = "crate::settings::default_true")]
    pub debug: bool,
    /// What the ETW tracer records — the same nested [`EtwConfig`] shape the
    /// host path uses (`SessionStateUI::etw`), so a capture knob exists in one
    /// type only. Defaulted so sessions persisted before this field existed
    /// still deserialize (→ the historical behavior).
    #[serde(default)]
    pub etw: EtwConfig,
}

/// Stable identity for a launch in an existing Linux environment. The container
/// name is for display only: Docker calls and persistence use its full ID.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum LinuxGuest {
    Docker { context: String, container_id: String, container_name: String },
    Wsl { distribution: String },
}

impl LinuxGuest {
    fn store_key(&self, command: &str) -> String {
        // NUL cannot start a real legacy command. Each variable selector field
        // is byte-length-prefixed; the final field is the verbatim command.
        match self {
            Self::Docker { context, container_id, .. } =>
                format!("\0docker:{}:{context}{}:{container_id}{command}", context.len(), container_id.len()),
            Self::Wsl { distribution } => format!("\0wsl:{}:{distribution}{command}", distribution.len()),
        }
    }
}

// Serializable snapshot of session state for frontend communication
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DebugSessionUI {
    pub id: String,
    pub snapshot_revision: u64,
    pub run_id: u64,
    pub pause_id: u64,
    /// Stop emulation suppresses this physical pause only, across panel mounts.
    pub emulation_stopped: bool,
    pub name: String,
    pub server_url: String,
    pub launch_command: String,
    pub working_directory: Option<String>,
    /// Extra environment variables for a launch, merged over the debugger's
    /// own environment. `None` inherits unchanged.
    pub environment: Option<Vec<(String, String)>>,
    pub is_local_run: bool,
    /// When set, this session attaches to an already-running process (by PID)
    /// instead of launching `launch_command`.
    pub attach_pid: Option<u32>,
    /// When true, this session opens the target non-invasively (no debugger attach).
    pub non_invasive: bool,
    /// When set, this session launches/debugs its target inside a Windows Sandbox.
    pub sandbox: Option<SandboxSettings>,
    #[serde(default)]
    pub linux_guest: Option<LinuxGuest>,
    /// Session-level (host) ETW config; present ⇒ the ETW panel is active.
    pub etw: Option<EtwConfig>,
    pub status: SessionStatusUI,
    pub current_event: Option<DebugEventInfo>,
    /// Reported code address of the event, not the selected thread's resume PC.
    /// Windows' raw ExceptionAddress can be an interior byte (x86 `CD 03`);
    /// never infer a different row, or use a watchpoint's data address here.
    pub stop_address: Option<String>,
    /// Thread the user explicitly switched to (WinDbg `~Ns`); `None` = the
    /// event thread. Reset on every new debug event.
    pub selected_thread_id: Option<u32>,
    /// The process's initial ("main") thread; see `SessionStateUI::main_tid`.
    pub main_thread_id: Option<u32>,
    /// The target's instruction-set architecture once a process exists
    /// (`X86` for a WOW64 target); `None` before launch/attach/open.
    pub arch: Option<joybug_core::interfaces::Architecture>,
    /// Pointer width of the target (4 for WOW64), 8 until the arch is known.
    pub pointer_size: u8,
    pub created_at: String,
    pub disassembly_window_open: bool,
    pub registers_window_open: bool,
    pub callstack_window_open: bool,
    pub breakpoints: Vec<BreakpointInfo>,
    pub patches: Vec<PatchInfo>,
    #[serde(default)]
    pub bookmark_revision: u64,
    pub bookmarks: Vec<ResolvedBookmark>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum SessionStatusUI {
    Stopped,
    Running,
    /// The configured guest is being prepared; no debuggee exists yet.
    Provisioning,
    Paused,
    /// Non-invasive session: the target process is opened (by PID) for
    /// memory/enumeration operations but never attached with a debugger, so
    /// there is no debug loop and no run/step/continue.
    Open,
    Error(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Serializablex64ThreadContext {
    pub rax: String, pub rbx: String, pub rcx: String, pub rdx: String,
    pub rsi: String, pub rdi: String, pub rbp: String, pub rsp: String,
    pub rip: String,
    pub r8: String, pub r9: String, pub r10: String, pub r11: String,
    pub r12: String, pub r13: String, pub r14: String, pub r15: String,
    pub eflags: String,
    // 128-bit XMM registers, formatted "0x" + 32 hex digits (high 64 bits then low).
    pub xmm0: String, pub xmm1: String, pub xmm2: String, pub xmm3: String,
    pub xmm4: String, pub xmm5: String, pub xmm6: String, pub xmm7: String,
    pub xmm8: String, pub xmm9: String, pub xmm10: String, pub xmm11: String,
    pub xmm12: String, pub xmm13: String, pub xmm14: String, pub xmm15: String,
    // Debug registers (64-bit hex): DR0-DR3 address slots, DR6 status, DR7 control.
    pub dr0: String, pub dr1: String, pub dr2: String, pub dr3: String,
    pub dr6: String, pub dr7: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SerializableArm64ThreadContext {
    // General purpose registers
    pub x0: String, pub x1: String, pub x2: String, pub x3: String,
    pub x4: String, pub x5: String, pub x6: String, pub x7: String,
    pub x8: String, pub x9: String, pub x10: String, pub x11: String,
    pub x12: String, pub x13: String, pub x14: String, pub x15: String,
    pub x16: String, pub x17: String, pub x18: String, pub x19: String,
    pub x20: String, pub x21: String, pub x22: String, pub x23: String,
    pub x24: String, pub x25: String, pub x26: String, pub x27: String,
    pub x28: String, pub x29: String, pub x30: String,
    
    // Stack pointer and program counter
    pub sp: String,
    pub pc: String,

    // Processor state
    pub cpsr: String,

    // NEON/SIMD & floating-point state. V0-V31 are 128-bit vector registers,
    // formatted as "0x" + 32 hex digits (high 64 bits then low 64) to match the
    // x64 XMM encoding the frontend's lane decoder expects. Fpcr/Fpsr are the
    // floating-point control/status registers.
    #[serde(default)] pub v0: String, #[serde(default)] pub v1: String,
    #[serde(default)] pub v2: String, #[serde(default)] pub v3: String,
    #[serde(default)] pub v4: String, #[serde(default)] pub v5: String,
    #[serde(default)] pub v6: String, #[serde(default)] pub v7: String,
    #[serde(default)] pub v8: String, #[serde(default)] pub v9: String,
    #[serde(default)] pub v10: String, #[serde(default)] pub v11: String,
    #[serde(default)] pub v12: String, #[serde(default)] pub v13: String,
    #[serde(default)] pub v14: String, #[serde(default)] pub v15: String,
    #[serde(default)] pub v16: String, #[serde(default)] pub v17: String,
    #[serde(default)] pub v18: String, #[serde(default)] pub v19: String,
    #[serde(default)] pub v20: String, #[serde(default)] pub v21: String,
    #[serde(default)] pub v22: String, #[serde(default)] pub v23: String,
    #[serde(default)] pub v24: String, #[serde(default)] pub v25: String,
    #[serde(default)] pub v26: String, #[serde(default)] pub v27: String,
    #[serde(default)] pub v28: String, #[serde(default)] pub v29: String,
    #[serde(default)] pub v30: String, #[serde(default)] pub v31: String,
    #[serde(default)] pub fpcr: String,
    #[serde(default)] pub fpsr: String,
}

/// A 32-bit x86 (WOW64) thread. Values are "0x" + 8 hex digits; XMM0-7 come
/// from the FXSAVE area of the WOW64 context and use the same 128-bit layout
/// as the x64 XMM strings; the segment selectors are informational.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SerializableX86ThreadContext {
    pub eax: String, pub ebx: String, pub ecx: String, pub edx: String,
    pub esi: String, pub edi: String, pub ebp: String, pub esp: String,
    pub eip: String,
    pub eflags: String,
    pub cs: String, pub ds: String, pub es: String, pub fs: String, pub gs: String, pub ss: String,
    pub xmm0: String, pub xmm1: String, pub xmm2: String, pub xmm3: String,
    pub xmm4: String, pub xmm5: String, pub xmm6: String, pub xmm7: String,
    pub dr0: String, pub dr1: String, pub dr2: String, pub dr3: String,
    pub dr6: String, pub dr7: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "arch")]
pub enum SerializableThreadContext {
    X64(Serializablex64ThreadContext),
    Arm64(SerializableArm64ThreadContext),
    X86(SerializableX86ThreadContext),
}

impl SerializableThreadContext {
    pub fn architecture(&self) -> joybug_core::interfaces::Architecture {
        match self {
            SerializableThreadContext::X64(_) => joybug_core::interfaces::Architecture::X64,
            SerializableThreadContext::Arm64(_) => joybug_core::interfaces::Architecture::Arm64,
            SerializableThreadContext::X86(_) => joybug_core::interfaces::Architecture::X86,
        }
    }
}

/// Everything the UI shows about one exception event: the decoded
/// `EXCEPTION_RECORD` (code name, access kind and referenced address for an
/// access violation / in-page error), both addresses symbolized, the
/// callstack captured at the event, and the one-line `message` used for the
/// log entry and the toast. Built by `session::exceptions::describe_exception`
/// on the debug-loop thread and carried on both `LogEntry` and
/// `DebugEventInfo`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExceptionDetail {
    pub code: u32,
    /// Symbolic name (`EXCEPTION_ACCESS_VIOLATION`) when the code is known.
    pub name: Option<String>,
    pub first_chance: bool,
    /// Faulting address as `0x…` at the target's pointer width. Addresses are
    /// strings, not numbers: a u64 above 2^53 (e.g. a read of -1) would lose
    /// precision in JSON.
    pub address: String,
    /// `module!symbol+0x..` or `module+0x..` for the faulting address.
    pub address_symbol: Option<String>,
    /// `read` / `write` / `execute` — only for access violations and in-page errors.
    pub access: Option<String>,
    pub referenced_address: Option<String>,
    pub referenced_symbol: Option<String>,
    /// In-page error only: the NTSTATUS that caused the fault.
    pub nt_status: Option<u32>,
    /// Raw `ExceptionInformation`, each as `0x…`.
    pub parameters: Vec<String>,
    pub callstack: Vec<crate::session::types::CallStackData>,
    /// `write to 0xDEAD0000 (mod!sym+0x10)` for a memory fault. Composed on
    /// this side so the log line and the UI never spell the verbs differently.
    pub access_clause: Option<String>,
    /// The one-line log/toast text. Server-side only — the frontend already
    /// has it as `LogEntry.message` / `DebugEventInfo.details`.
    #[serde(skip)]
    pub message: String,
}

/// Stack walks cached for the duration of a pause, keyed by `(pid, tid)`, so
/// the exception capture, the Stack panel and Threads-panel hovers share one
/// `GetCallStack` round-trip per thread. A map rather than a single slot
/// because hovering thread A → B → A must not re-walk A.
/// See `session::callstack::cached_or_walk_call_stack`.
pub type CallStackCache = HashMap<(u32, u32), Vec<crate::session::types::CallStackData>>;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DebugEventInfo {
    pub event_type: String,
    pub process_id: u32,
    /// Thread that raised the debug event. The thread whose context is
    /// displayed is `DebugSessionUI::selected_thread_id`, falling back to this.
    pub thread_id: u32,
    pub details: String,
    pub can_continue: bool,
    pub can_pass_exception: bool,
    pub address: Option<u64>,
    pub context: Option<SerializableThreadContext>,
    pub exception_code: Option<u32>,
    pub exception_first_chance: Option<bool>,
    /// Decoded exception record + callstack for `Exception` events.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exception: Option<ExceptionDetail>,
}

// Session state - the single source of truth for each session
pub struct SessionStateUI {
    // Session metadata
    pub id: String,
    pub name: String,
    pub server_url: String,
    pub launch_command: String,
    pub working_directory: Option<String>,
    /// Extra environment variables for a launch, merged over the debugger's
    /// own environment. `None` inherits unchanged.
    pub environment: Option<Vec<(String, String)>>,
    pub is_local_run: bool,
    /// When set, the session attaches to this already-running PID instead of
    /// launching `launch_command`.
    pub attach_pid: Option<u32>,
    /// When true, the session opens the target process non-invasively
    /// (`OpenProcess` only, no `DebugActiveProcess`/debug loop).
    pub non_invasive: bool,
    /// When set, the session launches/debugs its target inside a Windows Sandbox
    /// (a joybug-core server is provisioned inside the sandbox and `server_url`
    /// is pointed at it). `None` for local/remote sessions.
    pub sandbox: Option<SandboxSettings>,
    pub linux_guest: Option<LinuxGuest>,
    pub(crate) guest_lifecycle: crate::commands::GuestLifecycle,
    pub(crate) scan_queue: crate::commands::guest_ipc::ScanQueue,
    /// Session-level ETW config (host ETW). Present ⇒ collect ETW for this target
    /// even outside a sandbox. `None` for sessions with no host ETW. (Sandbox
    /// sessions carry their ETW config inside `sandbox` for now.)
    pub etw: Option<EtwConfig>,
    /// Guest-path-rewritten launch command, produced by sandbox provisioning and
    /// consumed by the runner in place of `launch_command` (which stays the
    /// host-facing persistence key). `None` for non-sandbox runs.
    pub effective_launch_command: Option<String>,
    /// Guest working directory for a sandbox run; see `effective_launch_command`.
    pub effective_working_directory: Option<String>,
    /// WER's event handle from a JIT (`-p/-e`) launch. Signalled once the
    /// attach has produced its first event (or failed) so the OS stops waiting
    /// on the crashed process; `None` for every other session.
    pub jit_event_handle: Option<u64>,
    /// The live PID a non-invasive session is operating on, resolved at start.
    /// Used as the OOB pid source when there is no `current_event`.
    pub open_pid: Option<u32>,
    pub embedded_server_port: Option<u16>,
    pub created_at: String,

    // Runtime state
    pub(crate) activity: crate::activity::ActivityRun,
    snapshot_revision: u64,
    pub(crate) emulations: crate::commands::EmulationPause,
    pub status: SessionStatusUI,
    pub events: Vec<joybug_core::protocol_io::DebugEvent>,
    pub modules: Vec<joybug_core::protocol_io::ModuleInfo>,
    /// Acquire this gate before the session mutex on mutation paths. Never
    /// hold either lock across a waiting symbol request.
    pub(crate) breakpoint_gate: Arc<Mutex<()>>,
    pub(crate) breakpoint_modules: crate::session::module_breakpoints::Mappings,
    pub threads: Vec<joybug_core::protocol_io::ThreadInfo>,
    pub current_event: Option<joybug_core::protocol_io::DebugEvent>,
    pub current_context: Option<SerializableThreadContext>,
    /// Instruction-set architecture of the live target, recorded at
    /// ProcessCreated / non-invasive open (`X86` for a WOW64 process). Drives
    /// disassembly, emulation and every pointer-width decision while a process
    /// exists; `None` when there is none.
    pub arch: Option<joybug_core::interfaces::Architecture>,
    /// Thread the UI is switched to while paused. Registers, call stack and
    /// register writes target this thread; stepping always continues the event
    /// thread (Windows can't step a non-event thread). Cleared on every pause.
    pub selected_tid: Option<u32>,
    /// The process's initial thread — the one Windows names in
    /// `CREATE_PROCESS_DEBUG_EVENT`, i.e. the thread that runs the image entry
    /// point. Recorded once per run from `ProcessCreated` and never updated, so
    /// the label survives the thread's own exit being the reason it disappears
    /// from the list. `None` for a non-invasive Open session, which receives no
    /// debug events at all, and for a run that hasn't started.
    pub main_tid: Option<u32>,
    pub ui_sender: Option<mpsc::Sender<QueuedCommand>>,
    pub ui_receiver: Option<mpsc::Receiver<QueuedCommand>>,
    pub debug_result: Option<Result<(), String>>, // Track if debug session succeeded or failed
    /// Completion of the desktop run's lifecycle owner, not its independent
    /// read-only jobs. A replacement cannot overlap its final session writes.
    pub(crate) desktop_exit: Option<Arc<crate::commands::DesktopExit>>,
    /// In-memory mirror of this target's persisted failed-symbols list, lazily
    /// loaded on first use. The status poll runs every second; diffing against
    /// this keeps it off the disk entirely except on real transitions. Not
    /// cleared on stop — the store is per-target, so the mirror stays valid
    /// across runs. All access goes through `session::symbols`.
    pub failed_symbols_cache: Option<Vec<String>>,
    
    // Window/Tab states
    pub is_disassembly_window_open: bool,
    pub is_registers_window_open: bool,
    pub is_callstack_window_open: bool,

    // Breakpoints
    pub breakpoints: Vec<BreakpointInfo>,

    // Patches
    pub patches: Vec<PatchInfo>,
    /// Bumped on every view-affecting patch change (apply/undo/enable/update,
    /// module reapply/deactivate, image-byte restore) and carried in the
    /// `patches-updated` event. The runner re-broadcasts that event on every
    /// pause with an unchanged list; listeners that do expensive work (the
    /// assembly view's full re-decode) refresh only when this changes.
    pub patches_revision: u64,

    // Manually-loaded PDBs, re-applied per module on (re)start.
    pub symbol_overrides: Vec<SymbolOverrideInfo>,

    // Orders definition commits and bookmark reads at capture, before IPC.
    pub bookmark_revision: u64,
    pub bookmarks: Vec<BookmarkInfo>,

    /// Decoded record of the current `Exception` event (set in `on_event`,
    /// cleared on every new event). Attached to `current_event` in
    /// `to_debug_session`.
    pub exception_detail: Option<ExceptionDetail>,
    /// Per-pause callstack cache; see `CallStackCache`.
    pub callstack_cache: CallStackCache,

    /// In-progress source-line step. When set, the debug loop keeps single-stepping
    /// (auto-continuing without pausing the UI) until the PC leaves the starting
    /// source line, then clears this and pauses. `None` = normal instruction stepping.
    pub source_step: Option<SourceStepState>,

    /// Lazily-built original on-disk images per module base, used to flag
    /// in-memory code that differs from the file (patch detection). Cleared on
    /// session restart; entries dropped on module unload. See `session::image_cache`.
    pub original_images: HashMap<u64, Arc<crate::session::image_cache::OriginalModuleImage>>,

    /// Caches for memory-region annotation (PE sections per module, PEB
    /// address, per-thread TEB/stack bounds). Pruned against the live
    /// module/thread lists on every regions refresh; cleared on restart
    /// (addresses change with ASLR).
    pub region_annotation_cache: crate::session::region_annotations::RegionAnnotationCache,

    /// Synthetic disassembly labels (entry point / TLS callbacks) per module
    /// base; see `crate::session::pe_anchors`. One `get_module_extra_info` per
    /// module per run.
    pub pe_anchor_cache: crate::session::pe_anchors::PeAnchorCache,
}

/// Transient state for an active source-line step (see SessionStateUI::source_step).
#[derive(Debug, Clone)]
pub struct SourceStepState {
    pub kind: joybug_core::protocol::StepKind,
    /// Starting (file, line); `None` when the start had no line info (degrades to
    /// a single instruction step).
    pub start: Option<(String, u32)>,
    pub count: u32,
}

/// Inputs for constructing a `SessionStateUI`. Grouped into a struct so the
/// several session-creation call sites stay readable as fields are added.
pub struct SessionInit {
    pub id: String,
    pub name: String,
    pub server_url: String,
    pub launch_command: String,
    pub working_directory: Option<String>,
    pub environment: Option<Vec<(String, String)>>,
    pub is_local_run: bool,
    pub attach_pid: Option<u32>,
    pub non_invasive: bool,
    pub jit_event_handle: Option<u64>,
    pub sandbox: Option<SandboxSettings>,
    pub linux_guest: Option<LinuxGuest>,
    pub etw: Option<EtwConfig>,
}

impl SessionStateUI {
    pub fn new(init: SessionInit) -> Self {
        let SessionInit {
            id,
            name,
            server_url,
            launch_command,
            working_directory,
            environment,
            is_local_run,
            attach_pid,
            non_invasive,
            jit_event_handle,
            sandbox,
            linux_guest,
            etw,
        } = init;
        let (step_sender, step_receiver) = mpsc::channel();
        Self {
            activity: crate::activity::ActivityRun::new(&id, None),
            snapshot_revision: 0,
            id,
            name,
            server_url,
            launch_command,
            working_directory,
            environment,
            is_local_run,
            attach_pid,
            non_invasive,
            sandbox,
            linux_guest,
            guest_lifecycle: Default::default(),
            scan_queue: Default::default(),
            etw,
            effective_launch_command: None,
            effective_working_directory: None,
            jit_event_handle,
            open_pid: None,
            embedded_server_port: None,
            created_at: chrono::Utc::now().format("%Y-%m-%d %H:%M:%S").to_string(),
            status: SessionStatusUI::Stopped,
            emulations: Default::default(),
            events: Vec::new(),
            modules: Vec::new(),
            breakpoint_gate: Default::default(),
            breakpoint_modules: Default::default(),
            threads: Vec::new(),
            current_event: None,
            current_context: None,
            arch: None,
            selected_tid: None,
            main_tid: None,
            ui_sender: Some(step_sender),
            ui_receiver: Some(step_receiver),
            debug_result: None,
            desktop_exit: None,
            failed_symbols_cache: None,
            is_disassembly_window_open: false,
            is_registers_window_open: false,
            is_callstack_window_open: false,
            breakpoints: Vec::new(),
            patches: Vec::new(),
            patches_revision: 0,
            symbol_overrides: Vec::new(),
            bookmark_revision: 0,
            bookmarks: Vec::new(),
            exception_detail: None,
            callstack_cache: CallStackCache::new(),
            source_step: None,
            original_images: HashMap::new(),
            region_annotation_cache: Default::default(),
            pe_anchor_cache: Default::default(),
        }
    }

    /// Unmanaged targets retain the exact keys used by older profiles.
    pub(crate) fn target_store_key(&self) -> std::borrow::Cow<'_, str> {
        match &self.linux_guest {
            Some(guest) => guest.store_key(&self.launch_command).into(),
            None => self.launch_command.as_str().into(),
        }
    }

    pub(crate) fn reload_target_stores(&mut self) {
        self.breakpoint_modules.clear_target();
        let key = self.target_store_key();
        let breakpoints = crate::breakpoint_store::load_breakpoints(&key);
        let patches = crate::patch_store::load_patches(&key);
        let symbol_overrides = crate::symbol_store::load_symbol_overrides(&key);
        self.bookmarks = crate::bookmark_store::load_bookmarks(&key);
        self.bookmark_revision += 1;
        self.breakpoints = breakpoints;
        self.patches = patches;
        self.symbol_overrides = symbol_overrides;
        self.failed_symbols_cache = None;
    }

    /// Free every per-run runtime resource: event/module/thread lists, the
    /// original-image and region-annotation caches (both can hold many MB), and
    /// stale server-side freeze handles. Called on stop (so a stopped session
    /// holds no memory for a dead target) and as part of `reset()`.
    pub fn clear_runtime_caches(&mut self) {
        self.emulations.end();
        self.events.clear();
        self.modules.clear();
        self.clear_breakpoint_bindings();
        self.threads.clear();
        self.current_event = None;
        self.current_context = None;
        self.arch = None;
        self.selected_tid = None;
        self.main_tid = None;
        self.open_pid = None;
        self.embedded_server_port = None;
        // Guest paths are regenerated by sandbox provisioning on each run.
        self.effective_launch_command = None;
        self.effective_working_directory = None;

        self.exception_detail = None;
        self.callstack_cache.clear();
        self.source_step = None;

        // Original-image cache is per-run (load bases change with ASLR).
        self.original_images.clear();
        self.region_annotation_cache = Default::default();
        self.pe_anchor_cache.clear();

        // Keep bookmarks but drop stale server-side freeze handles (the freeze
        // threads die with the run's server connection).
        self.bookmark_revision += 1;
        for bm in &mut self.bookmarks {
            bm.freeze_id = None;
        }
    }

    pub(crate) fn clear_breakpoint_bindings(&mut self) {
        self.breakpoint_modules.clear();
        self.breakpoints.retain(|bp| !bp.auto && !bp.single_shot);
        for bp in &mut self.breakpoints {
            bp.is_active = false;
            bp.address = 0;
            bp.trap_mapping = None;
            bp.binding_error = None;
        }
    }

    // Reset the state of a session to be ready for a new run
    pub fn reset(&mut self) {
        self.clear_runtime_caches();
        self.debug_result = None;

        // Reset window states
        self.is_disassembly_window_open = false;
        self.is_registers_window_open = false;
        self.is_callstack_window_open = false;

        // Breakpoint intents survived clear_runtime_caches; live bindings did not.

        // Keep patches but mark all as unapplied/unresolved
        for patch in &mut self.patches {
            patch.is_applied = false;
            patch.address = 0;
        }

        let (step_sender, step_receiver) = mpsc::channel();
        self.ui_sender = Some(step_sender);
        self.ui_receiver = Some(step_receiver);
    }

    /// Thread that UI context operations (registers, call stack) target: the
    /// user-selected thread, else the event thread.
    pub fn active_tid(&self, event: &joybug_core::protocol_io::DebugEvent) -> u32 {
        self.selected_tid.unwrap_or_else(|| event.tid())
    }

    /// The target's architecture: the process architecture recorded at
    /// create/attach/open, else the shape of the current context, else the
    /// host's.
    pub fn target_arch(&self) -> joybug_core::interfaces::Architecture {
        self.arch
            .or_else(|| self.current_context.as_ref().map(|c| c.architecture()))
            .unwrap_or_else(joybug_core::interfaces::Architecture::from_native)
    }

    /// Instruction pointer of `current_context`, if any.
    fn context_ip(&self) -> Option<u64> {
        let hex = match &self.current_context {
            Some(SerializableThreadContext::X64(ctx)) => &ctx.rip,
            Some(SerializableThreadContext::Arm64(ctx)) => &ctx.pc,
            Some(SerializableThreadContext::X86(ctx)) => &ctx.eip,
            None => return None,
        };
        u64::from_str_radix(hex.trim_start_matches("0x"), 16).ok()
    }

    /// Order snapshots at capture, before their IPC delivery can race another
    /// thread publishing Stop, a step, or the next physical pause.
    pub fn to_debug_session(&mut self) -> DebugSessionUI {
        self.snapshot_revision += 1;
        DebugSessionUI {
            id: self.id.clone(),
            snapshot_revision: self.snapshot_revision,
            run_id: self.activity.id(),
            pause_id: self.emulations.id,
            emulation_stopped: self.emulations.stopped,
            name: self.name.clone(),
            server_url: self.server_url.clone(),
            launch_command: self.launch_command.clone(),
            working_directory: self.working_directory.clone(),
            environment: self.environment.clone(),
            is_local_run: self.is_local_run,
            attach_pid: self.attach_pid,
            non_invasive: self.non_invasive,
            sandbox: self.sandbox.clone(),
            linux_guest: self.linux_guest.clone(),
            etw: self.etw.clone(),
            status: self.status.clone(),
            stop_address: match (&self.status, self.current_event.as_ref()) {
                (SessionStatusUI::Paused, Some(event)) => {
                    use joybug_core::protocol_io::DebugEvent;
                    match event {
                        DebugEvent::Breakpoint { address, .. }
                        | DebugEvent::InitialBreakpoint { address, .. }
                        | DebugEvent::SingleShotBreakpoint { address, .. }
                        | DebugEvent::Exception { address, .. }
                        | DebugEvent::StepComplete { address, .. }
                        | DebugEvent::HardwareBreakpoint {
                            address,
                            bp_type: joybug_core::protocol::HardwareBreakpointType::Execute,
                            ..
                        } => Some(format!("0x{address:x}")),
                        _ => None,
                    }
                }
                _ => None,
            },
            current_event: self.current_event.as_ref().map(|event| {
                let mut info = crate::events::debug_event_to_info(event);
                info.context = self.current_context.clone();
                if matches!(event, joybug_core::protocol_io::DebugEvent::Exception { .. }) {
                    if let Some(detail) = &self.exception_detail {
                        info.details = detail.message.clone();
                        info.exception = Some(detail.clone());
                    }
                }

                // On a thread switch the event's own address (e.g. the
                // breakpoint that fired) belongs to the event thread, so the
                // shown location must come from the selected context instead.
                if self.selected_tid.is_some() || info.address.is_none() {
                    info.address = self.context_ip();
                }
                info
            }),
            selected_thread_id: self.selected_tid,
            main_thread_id: self.main_tid,
            arch: self.arch,
            pointer_size: self.target_arch().pointer_size() as u8,
            created_at: self.created_at.clone(),
            disassembly_window_open: self.is_disassembly_window_open,
            registers_window_open: self.is_registers_window_open,
            callstack_window_open: self.is_callstack_window_open,
            breakpoints: self.breakpoints.clone(),
            patches: self.patches.clone(),
            bookmark_revision: self.bookmark_revision,
            bookmarks: self
                .bookmarks
                .iter()
                .map(|bm| bm.to_resolved_static(self))
                .collect(),
        }
    }
}

// Global state - now just holding session states, no duplicate session storage
pub type SessionStatesMap = Mutex<HashMap<String, Arc<Mutex<SessionStateUI>>>>;
pub type LogsState = Mutex<Vec<LogEntry>>;
pub type EmbeddedServersMap = Mutex<HashMap<String, joybug_core::local_server::LocalServer>>;
/// Live Windows Sandbox handles keyed by session id. Dropping a handle stops the
/// sandbox (`wsb stop`); see `crate::sandbox::SandboxHandle`. Same lifecycle as
/// `EmbeddedServersMap` — inserted at start, removed+dropped at stop/app-exit.
pub type SandboxHandlesMap = Mutex<HashMap<String, crate::sandbox::SandboxHandle>>;
/// Resident host-ETW tracers keyed by session id. Presence means an elevated
/// tracer has already been launched for that session (one UAC); the value is the
/// core [`joybug_core::etw::HostTracer`] handle, which writes `attach <pid>` into
/// its control file on each debuggee (re)start and `stop` on delete/app-exit.
/// This is what lets a debuggee restart reuse the running tracer instead of
/// prompting UAC again. Same lifecycle as `SandboxHandlesMap` except it is NOT
/// torn down on a plain stop (a restart is a stop+start and must keep the
/// tracer) — only on delete and app exit.
pub type HostTracersMap = Mutex<HashMap<String, crate::etw::HostTracer>>;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogEntry {
    pub timestamp: String,
    pub level: String,
    pub message: String,
    pub session_id: Option<String>,
    /// Structured record for exception log lines (unfoldable in the Logs page).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exception: Option<ExceptionDetail>,
}

impl LogEntry {
    pub fn new(level: &str, message: &str, session_id: Option<String>) -> Self {
        Self {
            timestamp: chrono::Utc::now()
                .format("%Y-%m-%d %H:%M:%S")
                .to_string(),
            level: level.to_string(),
            message: message.to_string(),
            session_id,
            exception: None,
        }
    }
}

#[cfg(test)]
mod guest_identity_tests {
    use super::LinuxGuest;

    #[test]
    fn store_namespaces_follow_identity_not_display_name_or_delimiters() {
        let guest = |context: &str, id: &str, name: &str| LinuxGuest::Docker {
            context: context.into(), container_id: id.into(), container_name: name.into(),
        };
        let first = guest("dev", "a", "worker");
        assert_eq!(first.store_key("./hello"), guest("dev", "a", "renamed").store_key("./hello"));
        assert_ne!(first.store_key("./hello"), guest("dev", "b", "worker").store_key("./hello"));
        assert_ne!(first.store_key("./hello"), guest("other", "a", "worker").store_key("./hello"));
        assert_ne!(first.store_key("./hello"), first.store_key("./other"));
        let distro = |d: &str| LinuxGuest::Wsl { distribution: d.into() };
        assert_ne!(distro("one:two").store_key("three"), distro("one").store_key("two:three"));
        assert_ne!(first.store_key("./hello"), distro("worker").store_key("./hello"));
    }
}
