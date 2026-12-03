use tauri::{AppHandle, Emitter};
use tracing::{debug, error};

use joybug_core::protocol_io::LineLookup;

use super::types::DebugSession;
use crate::guest_files::Mapping;

// Payloads are shared with the OOB fallback path in commands/source.rs so both
// paths emit byte-identical events. Addresses travel as hex strings (JS precision).

#[derive(serde::Serialize)]
pub(crate) struct SourceLineInfoPayload {
    pub module_path: String,
    pub module_base: String,
    pub file_path: String,
    pub guest_grant: Option<String>,
    pub line: u32,
    pub checksum_kind: String,
    pub checksum: String,
}

#[derive(serde::Serialize)]
pub(crate) struct SourceLineResolvedPayload {
    pub session_id: String,
    pub address: String,
    pub info: Option<SourceLineInfoPayload>,
    /// No answer yet: the module's line table is still being parsed. The view
    /// asks again when the module's `line_info` status turns "ready".
    pub pending: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable: Option<String>,
}

#[derive(serde::Serialize)]
pub(crate) struct SourceLineMapEntry {
    pub address: String,
    pub rva: u32,
    pub length: u32,
    pub line: u32,
    pub line_end: u32,
}

#[derive(serde::Serialize)]
pub(crate) struct SourceFileLineMapPayload {
    pub session_id: String,
    pub module_base: String,
    pub file_path: String,
    pub guest_grant: Option<String>,
    pub checksum_kind: Option<String>,
    pub checksum: Option<String>,
    pub entries: Vec<SourceLineMapEntry>,
}

#[derive(serde::Serialize)]
pub(crate) struct SourceFilePayload {
    pub path: String,
    pub guest_grant: Option<String>,
    pub checksum_kind: String,
    pub checksum: String,
}

#[derive(serde::Serialize)]
pub(crate) struct SourceFilesListedPayload {
    pub session_id: String,
    pub module_base: String,
    pub files: Vec<SourceFilePayload>,
}

#[derive(serde::Serialize)]
pub(crate) struct SourceErrorPayload {
    pub session_id: String,
    pub error: String,
}

/// Resolve `address` to its source line for the Source view and emit the
/// terminal answer or failure as one address-scoped `source-line-resolved`.
/// Never waits for a line-table parse: the session thread and the pooled OOB
/// connection both serve other requests behind this one.
pub(crate) fn resolve_and_emit_source_line(session: &mut DebugSession, handle: &AppHandle, session_id: String, pid: u32, address: u64) {
    let mut span = crate::telemetry::span("app.source.resolve_line");
    let (guest, mapping) = {
        let state = session.state.lock().unwrap();
        (state.linux_guest.is_some(), state.modules.iter().find(|m| m.contains(address)).and_then(|m| Mapping::for_base(&state, m.base).ok().flatten()))
    };
    let result = if guest && mapping.is_none() {
        Err("Guest source mapping unavailable".to_owned())
    } else {
        session.try_resolve_address_to_line(pid, address).map_err(|e| e.to_string()).and_then(|lookup| {
            if let Some(m) = &mapping {
                if !m.current(&session.state.lock().unwrap())
                    || matches!(&lookup, LineLookup::Found(i) if m.base != i.module_base || m.name != i.module_path)
                {
                    return Err("Guest source mapping changed during lookup".into());
                }
            }
            Ok(lookup)
        })
    };
    span.attr("pending", matches!(result, Ok(LineLookup::Pending)) as u64);
    emit_source_line_resolved(handle, session_id, address, result, mapping.as_ref());
}

fn emit_source_line_resolved(handle: &AppHandle, session_id: String, address: u64, lookup: Result<LineLookup, String>, mapping: Option<&Mapping>) {
    let (info, pending, unavailable) = match lookup {
        Ok(LineLookup::Found(info)) => (Some(*info), false, None),
        Ok(LineLookup::NoLineInfo) => (None, false, None),
        Ok(LineLookup::Pending) => (None, true, None),
        Err(reason) => (None, false, Some(reason)),
    };
    let payload = SourceLineResolvedPayload {
        session_id,
        address: format!("{:#X}", address),
        pending,
        unavailable,
        info: info.map(|i| SourceLineInfoPayload {
            module_base: format!("{:#X}", i.module_base),
            guest_grant: mapping.filter(|m| m.base == i.module_base && m.name == i.module_path).map(|m| m.grant_source(&i.file)),
            module_path: i.module_path,
            file_path: i.file.path,
            line: i.line_entry.line_start,
            checksum_kind: i.file.checksum_kind,
            checksum: i.file.checksum,
        }),
    };
    if let Err(e) = handle.emit("source-line-resolved", &payload) {
        error!("Failed to emit source-line-resolved event: {}", e);
    }
}

pub(crate) fn emit_source_file_line_map(
    handle: &AppHandle,
    session_id: String,
    module_base: u64,
    file_path: String,
    file: Option<joybug_core::interfaces::SourceFileEntry>,
    entries: Vec<joybug_core::interfaces::LineEntry>,
    mapping: Option<&Mapping>,
) {
    let payload = SourceFileLineMapPayload {
        session_id,
        module_base: format!("{:#X}", module_base),
        guest_grant: mapping.map(Mapping::scope),
        file_path,
        checksum_kind: file.as_ref().map(|f| f.checksum_kind.clone()),
        checksum: file.as_ref().map(|f| f.checksum.clone()),
        entries: entries
            .iter()
            .map(|e| SourceLineMapEntry {
                address: format!("{:#X}", module_base + e.rva as u64),
                rva: e.rva,
                length: e.length,
                line: e.line_start,
                line_end: e.line_end,
            })
            .collect(),
    };
    if let Err(e) = handle.emit("source-file-line-map", &payload) {
        error!("Failed to emit source-file-line-map event: {}", e);
    }
}

pub(crate) fn emit_source_files_listed(
    handle: &AppHandle,
    session_id: String,
    module_base: u64,
    files: Vec<joybug_core::interfaces::SourceFileEntry>,
    mapping: Option<&Mapping>,
) {
    let payload = SourceFilesListedPayload {
        session_id,
        module_base: format!("{:#X}", module_base),
        files: files
            .into_iter()
            .map(|f| SourceFilePayload {
                guest_grant: mapping.map(|m| m.grant_source(&f)),
                path: f.path,
                checksum_kind: f.checksum_kind,
                checksum: f.checksum,
            })
            .collect(),
    };
    if let Err(e) = handle.emit("source-files-listed", &payload) {
        error!("Failed to emit source-files-listed event: {}", e);
    }
}

pub(crate) fn emit_source_error(handle: &AppHandle, event: &str, session_id: String, error_msg: String) {
    error!("Source request failed ({}): {}", event, error_msg);
    let _ = handle.emit(event, &SourceErrorPayload { session_id, error: error_msg });
}

fn session_id_of(session: &DebugSession) -> String {
    session.state.lock().unwrap().id.clone()
}

/// An address looked up for its `(source file path, line)` without waiting.
pub(crate) enum FileLine {
    Found(String, u32),
    /// No line for this address, or the lookup failed.
    None,
    /// The module's line table is still being parsed.
    Pending,
}

impl FileLine {
    pub(crate) fn found(self) -> Option<(String, u32)> {
        match self {
            FileLine::Found(path, line) => Some((path, line)),
            FileLine::None | FileLine::Pending => None,
        }
    }
}

/// Look up an address's source line without waiting for a line-table parse —
/// this runs on the session thread, where a wait is a stall of everything
/// queued behind it. A parse not yet done is started in the background.
pub(crate) fn lookup_file_line(session: &mut DebugSession, pid: u32, address: u64) -> FileLine {
    match session.try_resolve_address_to_line(pid, address) {
        Ok(LineLookup::Found(info)) => FileLine::Found(info.file.path, info.line_entry.line_start),
        Ok(LineLookup::Pending) => FileLine::Pending,
        Ok(LineLookup::NoLineInfo) | Err(_) => FileLine::None,
    }
}

/// [`lookup_file_line`] for callers that treat "not yet" like "none": a
/// source-line step taken while the table is still loading steps one
/// instruction, like a step with no line info.
pub(crate) fn resolve_file_line(session: &mut DebugSession, pid: u32, address: u64) -> Option<(String, u32)> {
    lookup_file_line(session, pid, address).found()
}

/// Resolve an address to file:line and emit `source-line-resolved`.
pub(crate) fn process_resolve_address_to_line(
    session: &mut DebugSession,
    app_handle: &Option<AppHandle>,
    event: &joybug_core::protocol_io::DebugEvent,
    address: u64,
) {
    let pid = event.pid();
    debug!("📤 Processing resolve-address-to-line: pid={}, address=0x{:X}", pid, address);
    let Some(handle) = app_handle.as_ref() else { return };
    let session_id = session_id_of(session);
    resolve_and_emit_source_line(session, handle, session_id, pid, address);
}

/// Fetch the line map for one source file (bounded to `start_line..=end_line`
/// when given) and emit `source-file-line-map`.
pub(crate) fn process_get_source_file_line_map(
    session: &mut DebugSession,
    app_handle: &Option<AppHandle>,
    event: &joybug_core::protocol_io::DebugEvent,
    module_base: u64,
    file_path: &str,
    start_line: Option<u32>,
    end_line: Option<u32>,
) {
    let pid = event.pid();
    debug!("📤 Processing source-file-line-map: pid={}, module_base=0x{:X}, file={}, range={:?}..{:?}", pid, module_base, file_path, start_line, end_line);
    let Some(handle) = app_handle.as_ref() else { return };
    let session_id = session_id_of(session);
    let mapping = Mapping::for_base(&session.state.lock().unwrap(), module_base).ok().flatten();
    match session.get_source_file_line_map(pid, module_base, file_path, start_line, end_line) {
        Ok((file, entries)) => {
            emit_source_file_line_map(handle, session_id, module_base, file_path.to_string(), file, entries, mapping.as_ref())
        }
        Err(e) => emit_source_error(handle, "source-file-line-map-error", session_id, e.to_string()),
    }
}

/// List a module's source files and emit `source-files-listed`.
pub(crate) fn process_list_source_files(
    session: &mut DebugSession,
    app_handle: &Option<AppHandle>,
    event: &joybug_core::protocol_io::DebugEvent,
    module_base: u64,
) {
    let pid = event.pid();
    debug!("📤 Processing list-source-files: pid={}, module_base=0x{:X}", pid, module_base);
    let Some(handle) = app_handle.as_ref() else { return };
    let session_id = session_id_of(session);
    let Ok(mapping) = Mapping::for_base(&session.state.lock().unwrap(), module_base) else { return };
    match session.list_source_files(pid, module_base) {
        Ok(files) => emit_source_files_listed(handle, session_id, module_base, files, mapping.as_ref()),
        Err(e) => emit_source_error(handle, "source-files-error", session_id, e.to_string()),
    }
}
