use std::collections::HashSet;

use joybug_core::interfaces::Instruction;
use joybug_core::protocol_io::{EmulateResult, EmulationMode};
use tauri::{AppHandle, Emitter};
use tracing::{debug, error};

use crate::commands::{emit_probe_end, EmulationProbe};
use crate::error::{Error, Result};

use super::helpers::{
    effective_op_str, find_module_for_address, format_symbol, get_modules_snapshot, module_offset_label,
    symbolize_address_while,
};
use super::types::{DebugSession, EmulationInstructionInfo, EmulationResultPayload, MemorySnapshotEntry};

/// Extracts PC addresses from Tenet trace text (first key=value on each line is always the PC)
fn pc_from_tenet_line(line: &str) -> Option<u64> {
    let first_field = line.split(',').next()?;
    let (_, hex) = first_field.split_once('=')?;
    let hex_val = hex.trim_start_matches("0x").trim_start_matches("0X");
    u64::from_str_radix(hex_val, 16).ok()
}

/// What one emulation run produced, before it is shaped for the frontend —
/// the common ground between the session path (a wire response) and the PE
/// viewer's process-less path (a core `EmulationResult`).
pub(crate) struct EmulationOutcome {
    pub final_pc: Option<u64>,
    pub instructions_executed: usize,
    pub stop_reason: String,
    pub time_us: u64,
    pub pages_loaded: Option<usize>,
    pub basic_blocks: Vec<u64>,
    /// Tenet trace text (InstructionTrace mode only).
    pub trace_text: Option<String>,
    pub stats_text: String,
    pub memory_snapshots: Vec<(u64, Vec<u8>)>,
}

impl EmulationOutcome {
    /// The addresses the run touched that the footer's trace/block rows show,
    /// deduplicated in first-seen order: every traced PC, or every basic-block
    /// start. Empty in the other modes.
    pub(crate) fn enrichment_addresses(&self, mode: EmulationMode, active: impl Fn() -> bool) -> Vec<u64> {
        fn unique(pcs: impl Iterator<Item = u64>, active: impl Fn() -> bool) -> Vec<u64> {
            let mut seen = HashSet::new();
            pcs.enumerate()
                .take_while(|(i, _)| i % 256 != 0 || active())
                .filter_map(|(_, pc)| seen.insert(pc).then_some(pc))
                .collect()
        }
        match mode {
            EmulationMode::InstructionTrace => unique(
                self.trace_text.as_deref().unwrap_or_default().lines().filter_map(pc_from_tenet_line), active,
            ),
            EmulationMode::BasicBlock => unique(self.basic_blocks.iter().copied(), active),
            _ => Vec::new(),
        }
    }

    /// The `emulation-result` payload: addresses as hex strings, snapshots as
    /// entries, the trace timing mirrored when there is a trace.
    pub(crate) fn into_payload(
        self,
        session_id: String,
        request_id: Option<String>,
        mode: EmulationMode,
        instruction_info: Vec<EmulationInstructionInfo>,
    ) -> EmulationResultPayload {
        EmulationResultPayload {
            session_id,
            request_id,
            mode: format!("{:?}", mode),
            final_pc: self.final_pc.map(|pc| format!("0x{:X}", pc)),
            instructions_executed: self.instructions_executed,
            stop_reason: self.stop_reason,
            emulation_time_us: self.time_us,
            pages_loaded: self.pages_loaded,
            basic_blocks: self.basic_blocks.iter().map(|a| format!("0x{:X}", a)).collect(),
            trace_time_us: self.trace_text.as_ref().map(|_| self.time_us),
            trace_text: self.trace_text,
            instruction_info,
            stats_text: self.stats_text,
            memory_snapshots: self
                .memory_snapshots
                .into_iter()
                .map(|(addr, data)| MemorySnapshotEntry { address: format!("0x{:X}", addr), data })
                .collect(),
        }
    }
}

/// Per-address instruction info for the footer rows: `disassemble_one` yields
/// the instruction at an address and its symbol label, or `None` to skip it.
pub(crate) fn instruction_info(
    addresses: impl IntoIterator<Item = u64>,
    disassemble_one: impl FnMut(u64) -> Option<(Instruction, Option<String>)>,
) -> Vec<EmulationInstructionInfo> {
    addresses.into_iter().filter_map(disassemble_one).map(instruction_row).collect()
}

fn instruction_row((inst, symbol): (Instruction, Option<String>)) -> EmulationInstructionInfo {
    EmulationInstructionInfo {
        address: format!("0x{:X}", inst.address),
        symbol,
        op_str: effective_op_str(&inst),
        mnemonic: inst.mnemonic,
        jump_target: inst.jump_target.filter(|_| inst.is_jump || inst.is_call).map(|addr| format!("{addr:#X}")),
        mem_ref: inst.mem_ref.map(|addr| format!("{addr:#X}")),
    }
}

/// A negative debugger reply is local to a probe. Failed framing/I/O has
/// invalidated the primary stream; only the debug-loop owner can retire it.
fn require_primary(session: &DebugSession, detail: impl std::fmt::Display) -> Result<()> {
    if session.stream.lock().unwrap().is_closed() {
        return Err(Error::ConnectionFailed(format!("Primary connection lost during emulation: {detail}")));
    }
    Ok(())
}

/// Disassembles a set of unique addresses (1 instruction each) through the session.
fn disassemble_addresses(
    session: &mut DebugSession,
    pid: u32,
    addresses: impl Iterator<Item = u64>,
    arch: joybug_core::interfaces::Architecture,
) -> Result<Vec<EmulationInstructionInfo>> {
    let modules = get_modules_snapshot(session);
    let mut rows = Vec::new();
    for addr in addresses {
        let instructions = match session.disassemble_memory(pid, addr, 1, arch) {
            Ok(instructions) => instructions,
            Err(err) => { require_primary(session, err)?; continue; }
        };
        let Some(inst) = instructions.into_iter().next() else { continue };
        let symbol = if let Some(ref sym) = inst.symbol_info {
            Some(format_symbol(&sym.module_name, &sym.symbol_name, sym.offset))
        } else if let Some((mod_name, offset)) = find_module_for_address(&modules, inst.address) {
            Some(module_offset_label(&mod_name, offset))
        } else {
            None
        };
        rows.push(instruction_row((inst, symbol)));
    }
    Ok(rows)
}

/// Symbolize a raw hex address in a stop_reason string, trying symbol resolution then module+offset fallback.
fn symbolize_address_in_stop_reason(
    session: &mut DebugSession,
    pid: u32,
    stop_reason: &str,
    prefix_pos: usize,
    active: &impl Fn() -> bool,
) -> Option<String> {
    let after_prefix = prefix_pos + 1;
    let end = prefix_pos + stop_reason[prefix_pos..].find(')')?;
    let hex_str = &stop_reason[after_prefix..end];
    let addr = u64::from_str_radix(&hex_str[2..], 16).ok()?;

    let modules = get_modules_snapshot(session);
    let label = symbolize_address_while(session, pid, addr, &modules, active)?;
    Some(format!("{}{}{}", &stop_reason[..after_prefix], label, &stop_reason[end..]))
}

/// Symbolize addresses in stop_reason strings like "Syscall(0x7FFC...)" or "ModuleTransition(mod1->mod2@0x7FFC...)"
fn symbolize_stop_reason(
    session: &mut DebugSession,
    pid: u32,
    stop_reason: &str,
    active: &impl Fn() -> bool,
) -> String {
    if let Some(start) = stop_reason.find("(0x") {
        if let Some(result) = symbolize_address_in_stop_reason(session, pid, stop_reason, start, active) {
            return result;
        }
    }
    if let Some(at_pos) = stop_reason.find("@0x") {
        if let Some(result) = symbolize_address_in_stop_reason(session, pid, stop_reason, at_pos, active) {
            return result;
        }
    }
    stop_reason.to_string()
}

/// Processes an emulation request and emits results to the frontend
pub(crate) fn process_emulation_request(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    event: &joybug_core::protocol_io::DebugEvent,
    probe: EmulationProbe,
    max_instructions: usize,
    mode: EmulationMode,
    exit_condition: Option<joybug_core::protocol_io::TraceExitCondition>,
    memory_reads: Vec<(u64, usize)>,
) -> Result<()> {
    let pid = event.pid();
    let tid = event.tid();
    let session_id = {
        let state = session.state.lock().unwrap();
        if !probe.start(&state) { return Ok(()); }
        state.id.clone()
    };
    let active = || probe.active();
    debug!("📤 Processing emulation request: pid={}, tid={}, max_instructions={}, mode={:?}", pid, tid, max_instructions, mode);

    let result = session.reserve_emulation(pid).and_then(|ticket| {
        if !probe.publish_ticket(ticket) {
            // Stop won while reservation was in flight. The primary socket is
            // idle here; no native execution may be sent for this ticket.
            let release = session.cancel_emulation(ticket);
            if let Err(err) = &release {
                if !session.stream.lock().unwrap().is_closed() && probe.belongs_to(&session.state.lock().unwrap()) {
                    if let Some(handle) = app_handle_clone {
                        crate::ui_logger::toast_error(handle, &format!("Could not release emulation reservation: {err}"));
                    }
                }
            }
            return release.map(|()| None);
        }
        session.emulate_reserved(ticket, pid, tid, max_instructions, mode, exit_condition, memory_reads)
    });
    probe.native_finished();
    if let Err(err) = &result { require_primary(session, err)?; }
    if !active() { return Ok(()); }

    match result {
        Ok(Some(result)) => {
            debug!("📥 Received emulation result");

            let arch = crate::commands::get_session_arch(&session.state);
            let mut outcome = match result {
                EmulateResult::Emulation(data) => EmulationOutcome {
                    final_pc: Some(data.final_pc),
                    instructions_executed: data.instructions_executed,
                    stop_reason: data.stop_reason,
                    time_us: data.emulation_time_us,
                    pages_loaded: Some(data.pages_loaded),
                    basic_blocks: data.basic_blocks,
                    trace_text: None,
                    stats_text: data.stats_text,
                    memory_snapshots: data.memory_snapshots,
                },
                EmulateResult::Trace(trace) => EmulationOutcome {
                    final_pc: trace.final_pc,
                    instructions_executed: trace.instructions_executed,
                    stop_reason: trace.stop_reason,
                    time_us: trace.trace_time_us,
                    pages_loaded: None,
                    basic_blocks: Vec::new(),
                    trace_text: Some(trace.trace_text),
                    stats_text: trace.stats_text,
                    memory_snapshots: Vec::new(),
                },
            };
            outcome.stop_reason = symbolize_stop_reason(session, pid, &outcome.stop_reason, &active);
            require_primary(session, "stop-reason lookup")?;

            let unique_addrs = outcome.enrichment_addresses(mode, active);
            let instruction_info = if !unique_addrs.is_empty() {
                debug!("📤 Disassembling {} unique addresses for emulation enrichment", unique_addrs.len());
                disassemble_addresses(session, pid, probe.enrichment_steps(&unique_addrs), arch)?
            } else {
                Vec::new()
            };

            if let Some(handle) = app_handle_clone {
                if !active() { return Ok(()); }
                #[derive(serde::Serialize, Clone)]
                struct LiveResult<'a> {
                    run_id: u64,
                    pause_id: u64,
                    #[serde(flatten)]
                    result: &'a EmulationResultPayload,
                }
                let mut payload = outcome.into_payload(session_id, None, mode, instruction_info);
                let Some(request_id) = probe.claim_terminal() else { return Ok(()); };
                payload.request_id = Some(request_id);
                let result = LiveResult { run_id: probe.run_id, pause_id: probe.pause_id, result: &payload };
                if let Err(e) = handle.emit("emulation-result", result) {
                    error!("Failed to emit emulation-result event: {}", e);
                }
            }
        }
        terminal => {
            let Some(request_id) = probe.claim_terminal() else { return Ok(()); };
            let error = terminal.err().map(|e| e.to_string());
            if let Some(error) = &error { error!("Failed to emulate instructions: {}", error); }
            if let Some(handle) = app_handle_clone {
                emit_probe_end(handle, &session_id, probe.run_id, probe.pause_id, &request_id, error.as_deref());
            }
        }
    }
    Ok(())
}
