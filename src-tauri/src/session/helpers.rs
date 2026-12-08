use crate::state::{SessionStateUI, SessionStatusUI};
use tauri::{AppHandle, Emitter};
use tracing::info;

use super::types::{DebugSession, ScanError, ScanScope};

/// Emits a `ScanError` payload on the given scan-domain error event
/// (e.g. "scan-memory-error", "pointer-scan-error", "string-scan-error").
pub(crate) fn emit_scan_error(
    handle: &AppHandle,
    event: &str,
    scope: ScanScope<'_>,
    error: impl std::fmt::Display,
) {
    let err = ScanError { scope, error: error.to_string() };
    if let Err(e) = handle.emit(event, &err) {
        tracing::error!("Failed to emit {event}: {e}");
    }
}

/// Format bytes into human readable format (KB, MB, GB)
pub(crate) fn format_bytes(bytes: u64) -> String {
    const KB: u64 = 1024;
    const MB: u64 = KB * 1024;
    const GB: u64 = MB * 1024;

    if bytes >= GB {
        format!("{:.1} GB", bytes as f64 / GB as f64)
    } else if bytes >= MB {
        format!("{:.1} MB", bytes as f64 / MB as f64)
    } else if bytes >= KB {
        format!("{:.1} KB", bytes as f64 / KB as f64)
    } else {
        format!("{} B", bytes)
    }
}

/// Resolve which live PID a stored attach/open target maps to. Prefers the
/// stored PID when it's still alive. Otherwise (the target was restarted and
/// got a new PID) falls back to matching by image name: exactly one match
/// resolves automatically; zero or several matches are an error the caller
/// surfaces (for several, the UI offers a picker).
pub(crate) fn match_target_pid(
    processes: &[joybug_core::protocol::ProcessInfo],
    stored_pid: u32,
    target_name: &str,
) -> std::result::Result<u32, String> {
    if processes.iter().any(|p| p.pid == stored_pid) {
        return Ok(stored_pid);
    }

    let want = target_name.to_lowercase();
    let matches: Vec<u32> = processes
        .iter()
        .filter(|p| p.name.to_lowercase() == want)
        .map(|p| p.pid)
        .collect();

    match matches.len() {
        1 => Ok(matches[0]),
        0 => Err(format!("Process '{}' is not running", target_name)),
        n => Err(format!(
            "{} processes named '{}' are running; pick one",
            n, target_name
        )),
    }
}

/// Extracts the filename (without extension) from a module path
pub(crate) fn extract_module_name(module_path: &str) -> String {
    ModuleNames::Desktop.stem(module_path).to_owned()
}

/// Clones the current module list from the shared session state.
pub(crate) fn get_modules_snapshot(session: &DebugSession) -> Vec<joybug_core::protocol_io::ModuleInfo> {
    session.state.lock().unwrap().modules.clone()
}

/// The session's module list: the debug-loop cache when it has one, otherwise a
/// live enumeration over the connection. A non-invasive `Open` session receives
/// no debug events, so its cached list is always empty — anything that must work
/// without an attach has to enumerate instead of reading the cache.
pub(crate) fn modules_or_enumerate(
    session: &mut DebugSession,
    pid: u32,
) -> Vec<joybug_core::protocol_io::ModuleInfo> {
    let cached = get_modules_snapshot(session);
    if !cached.is_empty() {
        return cached;
    }
    session.list_modules(pid).unwrap_or_default()
}

/// `(base, name)` pairs for the original-image cache, which keys by base and
/// builds from the module's on-disk path.
pub(crate) fn module_image_keys(
    modules: &[joybug_core::protocol_io::ModuleInfo],
) -> Vec<(u64, String)> {
    modules.iter().map(|m| (m.base, m.name.clone())).collect()
}

/// The module whose mapped range contains `address`.
pub(crate) fn module_containing(modules: &[joybug_core::protocol_io::ModuleInfo], address: u64) -> Option<&joybug_core::protocol_io::ModuleInfo> {
    modules.iter().find(|m| m.contains(address))
}

/// Finds the module containing the given address, returns (short_name, offset_from_base)
pub(crate) fn find_module_for_address(modules: &[joybug_core::protocol_io::ModuleInfo], address: u64) -> Option<(String, u64)> {
    module_containing(modules, address).map(|m| (extract_module_name(&m.name), address - m.base))
}

/// `module!symbol+0x..` when the server has a symbol for `address`, else the
/// PE pseudo-symbol (`module.EntryPoint+0x..`) when an anchor speaks for it,
/// else `module+0x..` when it lies in one of `modules`, else `None`. The resolve
/// blocks on a pending symbol load like every other paused-path resolve
/// (the callstack walk does the same per frame). Callers pass a module
/// snapshot they already hold so a batch of addresses clones the list once.
pub(crate) fn symbolize_address(
    session: &mut DebugSession,
    pid: u32,
    address: u64,
    modules: &[joybug_core::protocol_io::ModuleInfo],
) -> Option<String> {
    symbolize_address_while(session, pid, address, modules, || true)
}

pub(super) fn symbolize_address_while(
    session: &mut DebugSession,
    pid: u32,
    address: u64,
    modules: &[joybug_core::protocol_io::ModuleInfo],
    active: impl Fn() -> bool,
) -> Option<String> {
    if !active() { return None; }
    if let Ok((Some(module), Some(sym), Some(offset))) = session.resolve_address_to_symbol(pid, address) {
        return Some(format_symbol(&extract_module_name(&module), &sym.name, offset));
    }
    if !active() { return None; }
    if let Some(pseudo) = super::pe_anchors::resolve_pseudo_symbol(session, pid, address) {
        return Some(pseudo);
    }
    find_module_for_address(modules, address).map(|(m, off)| module_offset_label(&m, off))
}

/// Formats bytes as space-separated uppercase hex ("48 8B 05").
pub(crate) fn hex_join(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{:02X}", b)).collect::<Vec<_>>().join(" ")
}

/// Formats a symbol as "module!name+0xoffset"
pub(crate) fn format_symbol(module: &str, name: &str, offset: u64) -> String {
    format!("{}!{}+0x{:x}", module, name, offset)
}

/// Formats the bare `module+0x<offset>` label. The disassembly view no longer
/// emits these (its operand/column text is strict), but emulation symbols and
/// stop-reasons still do, and the frontend parses them back
/// (`resolveModuleName` in `src/lib/symbolUtils.ts`) so pasted/typed labels
/// navigate — keep the two formats in sync.
pub(crate) fn module_offset_label(module: &str, offset: u64) -> String {
    format!("{}+0x{:x}", module, offset)
}

/// Final operand text for an instruction. joybug-core substitutes only exact-symbol
/// (offset 0) operand targets; every other target stays raw hex by design
/// (strict mode) — no module+offset fallback.
pub(crate) fn effective_op_str(inst: &joybug_core::interfaces::Instruction) -> String {
    inst.symbolized_op_str.clone().unwrap_or_else(|| inst.op_str.clone())
}

/// Extracts just the filename from a full module path (e.g. "C:\Windows\ntdll.dll" -> "ntdll.dll").
pub(crate) fn module_short_name(full_path: &str) -> String {
    ModuleNames::Desktop.basename(full_path).to_owned()
}

/// Saved pre-guest records use desktop path parsing and case-folded names.
/// Managed Linux targets have POSIX filenames even on a Windows desktop.
#[derive(Clone, Copy)]
pub(crate) enum ModuleNames {
    Desktop,
    LinuxGuest,
}

impl SessionStateUI {
    pub(crate) fn module_names(&self) -> ModuleNames {
        if self.linux_guest.is_some() { ModuleNames::LinuxGuest } else { ModuleNames::Desktop }
    }
}

impl ModuleNames {
    pub(crate) fn windows(self) -> bool {
        matches!(self, Self::Desktop) && cfg!(windows)
    }

    pub(crate) fn basename(self, path: &str) -> &str {
        match self {
            Self::LinuxGuest => path.rsplit('/').next().unwrap_or(path),
            Self::Desktop => std::path::Path::new(path).file_name().and_then(|s| s.to_str()).unwrap_or(path),
        }
    }

    pub(crate) fn stem(self, path: &str) -> &str {
        if matches!(self, Self::Desktop) {
            return std::path::Path::new(path).file_stem().and_then(|s| s.to_str()).unwrap_or(path);
        }
        let name = self.basename(path);
        name.rsplit_once('.').filter(|(stem, _)| !stem.is_empty() && name != "..")
            .map_or(name, |(stem, _)| stem)
    }

    pub(crate) fn key(self, path: &str) -> String {
        let name = self.basename(path);
        match self {
            Self::LinuxGuest => name.to_owned(),
            Self::Desktop => name.to_lowercase(),
        }
    }

    pub(crate) fn equal(self, left: &str, right: &str) -> bool {
        match self {
            Self::LinuxGuest => left == right,
            Self::Desktop if left.is_ascii() && right.is_ascii() => left.eq_ignore_ascii_case(right),
            Self::Desktop => left.chars().flat_map(char::to_lowercase).eq(right.chars().flat_map(char::to_lowercase)),
        }
    }
}

/// Module's short-name persistence key, independent of ASLR.
pub(crate) fn module_key_at_base(state: &SessionStateUI, module_base: u64) -> Option<String> {
    state
        .modules
        .iter()
        .find(|m| m.base == module_base)
        .map(|m| state.module_names().key(&m.name))
}

/// True when a module's full path lives under the OS's system directories
/// (Windows: `\Windows\System32\` or `\Windows\SysWOW64\`; Linux: `/lib`,
/// `/lib64`, `/usr/lib`, `/usr/lib64`, `/usr/local/lib` and the vdso) — used to
/// split settings-driven auto breakpoints into "user" vs "system" module scopes.
pub(crate) fn is_system_module_path(full_path: &str, windows: bool) -> bool {
    if windows {
        let p = full_path.to_ascii_lowercase().replace('/', "\\");
        return p.contains(r"\windows\system32\") || p.contains(r"\windows\syswow64\");
    }
    full_path == "[vdso]"
        || ["/lib/", "/lib64/", "/usr/lib/", "/usr/lib64/", "/usr/local/lib/"]
            .iter()
            .any(|prefix| full_path.starts_with(prefix))
}

/// Match a user-supplied full path or short filename using the target's rules.
pub(crate) fn find_module_by_name<'a>(
    state: &'a SessionStateUI,
    name: &str,
) -> Option<&'a joybug_core::protocol_io::ModuleInfo> {
    let names = state.module_names();
    state.modules.iter().find(|m| names.equal(&m.name, name) || names.equal(names.basename(&m.name), name))
}

/// Reports a step error to the UI logger and toast.
pub(crate) fn report_step_error(
    session: &DebugSession,
    app_handle_clone: &Option<AppHandle>,
    msg: &str,
) {
    if let Some(ref handle) = app_handle_clone {
        let session_id = {
            let state = session.state.lock().unwrap();
            state.id.clone()
        };
        crate::ui_logger::log_error(handle, msg, Some(session_id));
        crate::ui_logger::toast_error(handle, msg);
    }
}

/// Updates session state (modules and threads) based on debug events
pub(crate) fn update_session_from_event(state: &mut SessionStateUI, event: &joybug_core::protocol_io::DebugEvent) {
    match event {
        joybug_core::protocol_io::DebugEvent::DllLoaded { dll_name, base_of_dll, size_of_dll, .. } => {
            let module_name = dll_name.clone().unwrap_or_else(|| format!("Unknown_0x{:X}", base_of_dll));
            let module = joybug_core::protocol_io::ModuleInfo {
                name: module_name.clone(),
                base: *base_of_dll,
                size: *size_of_dll,
            };
            if !state.modules.iter().any(|m| m.base == *base_of_dll) {
                state.modules.push(module);
                info!("Added module: {} at 0x{:X}", module_name, base_of_dll);
            }
        }
        joybug_core::protocol_io::DebugEvent::ThreadCreated { tid, start_address, .. } => {
            let thread = joybug_core::protocol_io::ThreadInfo {
                tid: *tid,
                start_address: *start_address,
                ..Default::default()
            };
            if !state.threads.iter().any(|t| t.tid == thread.tid) {
                state.threads.push(thread);
                info!("Added thread: {} at 0x{:X}", tid, start_address);
            }
        }
        joybug_core::protocol_io::DebugEvent::ProcessCreated { pid, tid, image_file_name, base_of_image, size_of_image, start_address } => {
            let module_name = image_file_name.clone().unwrap_or_else(|| "main.exe".to_string());
            let module = joybug_core::protocol_io::ModuleInfo {
                name: module_name.clone(),
                base: *base_of_image,
                size: *size_of_image,
            };
            if !state.modules.iter().any(|m| m.base == *base_of_image) {
                state.modules.push(module);
                info!("Added main executable module: {} at 0x{:X}", module_name, base_of_image);
            }

            let thread = joybug_core::protocol_io::ThreadInfo {
                tid: *tid,
                start_address: *start_address,
                ..Default::default()
            };
            if !state.threads.iter().any(|t| t.tid == thread.tid) {
                info!("Added initial thread: {} for process {} at 0x{:X}", tid, pid, thread.start_address);
                state.threads.push(thread);
            }
            // The thread Windows names here is the one that runs the image entry
            // point — the "main" thread the Threads panel badges. On an attach
            // it is whichever thread the kernel replays first, which is the head
            // of the process's thread list and so still the original one unless
            // it has already exited. First one wins, so a second process
            // announcing itself can't relabel the thread this session started on.
            state.main_tid.get_or_insert(*tid);
        }
        joybug_core::protocol_io::DebugEvent::ThreadExited { tid, .. } => {
            state.threads.retain(|t| t.tid != *tid);
            state.region_annotation_cache.threads.remove(tid);
            info!("Removed thread: {}", tid);
        }
        joybug_core::protocol_io::DebugEvent::DllUnloaded { base_of_dll, .. } => {
            state.modules.retain(|m| m.base != *base_of_dll);
            state.original_images.remove(base_of_dll);
            if let Some(run) = state.guest_lifecycle.active_run() { run.files.unload(*base_of_dll); }
            state.region_annotation_cache.sections.remove(base_of_dll);
            info!("Removed module at 0x{:X}", base_of_dll);
        }
        _ => {}
    }
}

/// Tear the run's live state down after `ProcessExited` when the session is
/// finalizing (i.e. not pausing on the event).
///
/// Deliberately NOT part of `update_session_from_event`: when "Stop on process
/// exit" is enabled we pause on that event instead, and the process object is
/// still fully inspectable there (its handles outlive the event until the final
/// `ContinueDebugEvent`), so the module/thread lists must survive until the user
/// resumes.
pub(crate) fn finalize_process_exit(state: &mut SessionStateUI) {
    state.modules.clear();
    state.clear_breakpoint_bindings();
    state.threads.clear();
    state.original_images.clear();
    state.region_annotation_cache = Default::default();
    state.callstack_cache.clear();
    state.status = SessionStatusUI::Stopped;
    info!("Process exited, session stopped.");
}
