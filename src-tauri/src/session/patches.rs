use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};
use tracing::{debug, error, info, warn};

use super::breakpoints::{arm_bp_of_kind, disarm_software, emit_breakpoints_event};
use super::module_breakpoints;
use super::types::DebugSession;
use crate::state::{PatchInfo, SessionStateUI};

#[derive(serde::Serialize)]
struct AssemblePatchError {
    session_id: String,
    error: String,
}

fn emit_assemble_patch_error(
    session: &DebugSession,
    app_handle_clone: &Option<AppHandle>,
    msg: String,
) {
    if let Some(ref handle) = app_handle_clone {
        let session_id = session.state.lock().unwrap().id.clone();
        let _ = handle.emit(
            "assemble-patch-error",
            &AssemblePatchError { session_id, error: msg },
        );
    }
}

pub(crate) fn persist_patches(session_state: &Arc<Mutex<SessionStateUI>>) {
    let state = session_state.lock().unwrap();
    crate::patch_store::save_patches(&state.target_store_key(), &state.patches);
}

/// `changed = true` marks a view-affecting change (bumps `patches_revision`);
/// the runner's every-pause re-broadcast passes `false` so listeners doing
/// expensive refreshes can skip it — by comparing revisions, or, when they
/// have no earlier event to compare with, by the payload's own `changed`.
pub(crate) fn emit_patches_event(
    session: &DebugSession,
    app_handle_clone: &Option<AppHandle>,
    changed: bool,
) {
    if let Some(ref handle) = app_handle_clone {
        emit_patches_event_from_state(&session.state, handle, changed);
    }
}

/// Emit `patches-updated` straight from session state — no client needed.
/// Used on process exit and for state-only edits while the session is Stopped.
pub(crate) fn emit_patches_event_from_state(
    session_state: &Arc<Mutex<SessionStateUI>>,
    handle: &AppHandle,
    changed: bool,
) {
    let (session_id, patches, revision) = {
        let mut state = session_state.lock().unwrap();
        if changed {
            state.patches_revision += 1;
        }
        (state.id.clone(), state.patches.clone(), state.patches_revision)
    };

    #[derive(serde::Serialize)]
    struct PatchesUpdatedEvent {
        session_id: String,
        patches: Vec<PatchInfo>,
        revision: u64,
        /// This emission reports a change, not the per-pause re-broadcast.
        changed: bool,
    }

    let payload = PatchesUpdatedEvent { session_id, patches, revision, changed };
    if let Err(e) = handle.emit("patches-updated", &payload) {
        error!("Failed to emit patches-updated event: {}", e);
    }
}

// ----- state-only edits (session Stopped: no process, no patch is applied) -----

/// The shared tail of every state-only edit: mutate under the lock, then emit
/// and persist -- in that order, once, so the offline paths can't drift apart.
fn edit_and_publish(
    session_state: &Arc<Mutex<SessionStateUI>>,
    handle: &AppHandle,
    edit: impl FnOnce(&mut SessionStateUI),
) {
    edit(&mut session_state.lock().unwrap());
    emit_patches_event_from_state(session_state, handle, true);
    persist_patches(session_state);
}


/// Flip the `enabled` flag of every patch matching `pred` without writing memory;
/// the patch is (re)applied on the next module load via `reapply_patches_for_module`.
/// Only valid while the session is Stopped. Emits + persists.
pub(crate) fn set_patch_enabled_offline(
    session_state: &Arc<Mutex<SessionStateUI>>,
    handle: &AppHandle,
    pred: impl Fn(&PatchInfo) -> bool,
    enabled: bool,
) {
    edit_and_publish(session_state, handle, |state| {
        for p in state.patches.iter_mut().filter(|p| pred(p)) {
            p.enabled = enabled;
            p.is_applied = false;
        }
    });
}

/// Regroup a patch. Only valid while the session is Stopped. Emits + persists.
pub(crate) fn update_patch_offline(
    session_state: &Arc<Mutex<SessionStateUI>>,
    handle: &AppHandle,
    patch_id: &str,
    group: Option<String>,
) {
    edit_and_publish(session_state, handle, |state| {
        if let Some(p) = state.patches.iter_mut().find(|p| p.id == patch_id) {
            p.group = group;
        }
    });
}

struct SuspendedTrap {
    id: String,
    address: u64,
    single_shot: bool,
    mapping: Option<(u64, u64)>,
}

pub(super) fn software_traps(
    state: &SessionStateUI,
) -> impl Iterator<Item = (&crate::state::BreakpointInfo, std::ops::Range<u64>)> {
    let width = state.target_arch().instruction_alignment() as u64;
    state.breakpoints.iter()
        .filter(|bp| bp.is_active && bp.bp_kind == "software" && bp.address != 0)
        .map(move |bp| (bp, bp.address..bp.address.saturating_add(width)))
}

/// All callers hold the breakpoint mutation gate through suspend/write/restore.
/// ARM64 traps can overlap a patch even if their first byte precedes it.
fn overlapping_traps(state: &SessionStateUI, address: u64, size: usize) -> Vec<SuspendedTrap> {
    let end = address.saturating_add(size as u64);
    software_traps(state)
        .filter(|(_, trap)| trap.start < end && address < trap.end)
        .map(|(bp, _)| SuspendedTrap {
            id: bp.id.clone(), address: bp.address, single_shot: bp.single_shot, mapping: bp.trap_mapping,
        })
        .collect()
}

fn suspend_overlapping_breakpoints(
    session: &mut DebugSession,
    handle: &Option<AppHandle>,
    pid: u32,
    address: u64,
    size: usize,
) -> Result<Vec<SuspendedTrap>, String> {
    let traps = overlapping_traps(&session.state.lock().unwrap(), address, size);
    for (i, trap) in traps.iter().enumerate() {
        let error = match disarm_software(session, pid, trap.address, trap.mapping) {
            Ok(true) => continue,
            Ok(false) => "Module mapping no longer exists".into(),
            Err(error) => error,
        };
        restore_suspended_breakpoints(session, handle, pid, &traps[..i]);
        return Err(format!("Could not suspend breakpoint at {:#x}: {error}", trap.address));
    }
    Ok(traps)
}

/// Re-arm previously suspended breakpoints. The re-arm path reads current memory
/// (which may now contain patched bytes) as the breakpoint's new "original" before
/// writing the breakpoint instruction on top, letting patches and BPs coexist.
fn restore_suspended_breakpoints(
    session: &mut DebugSession,
    handle: &Option<AppHandle>,
    pid: u32,
    traps: &[SuspendedTrap],
) {
    let mut changed = false;
    for trap in traps {
        if let Err(error) = arm_bp_of_kind(session, pid, trap.address, "software", None, None, trap.single_shot, trap.mapping) {
            warn!("Could not restore breakpoint at {:#x} after patch: {error}", trap.address);
            let mut state = session.state.lock().unwrap();
            if let Some(bp) = state.breakpoints.iter_mut().find(|bp| bp.id == trap.id) {
                bp.is_active = false;
                bp.binding_error = Some(format!("Could not re-arm breakpoint after patch: {error}"));
                changed = true;
            }
        }
    }
    if changed {
        emit_breakpoints_event(session, handle);
    }
}

fn nop_bytes(arch: joybug_core::interfaces::Architecture) -> &'static [u8] {
    match arch {
        joybug_core::interfaces::Architecture::X86
        | joybug_core::interfaces::Architecture::X64 => &[0x90],
        joybug_core::interfaces::Architecture::Arm64 => &[0x1F, 0x20, 0x03, 0xD5],
    }
}

/// Find the persisted module name and offset; use ("unknown", address) outside a mapping.
fn resolve_module_for_patch(state: &SessionStateUI, address: u64) -> (String, u64) {
    for m in &state.modules {
        let module_size = m.size.unwrap_or(0);
        if address >= m.base && (module_size == 0 || address < m.base + module_size) {
            return (state.module_names().key(&m.name), address - m.base);
        }
    }
    ("unknown".to_string(), address)
}

pub(crate) fn process_assemble_patch(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    event: &joybug_core::protocol_io::DebugEvent,
    address: u64,
    assembly_text: String,
    arch: joybug_core::interfaces::Architecture,
    nop_pad: bool,
) {
    let pid = event.pid();

    {
        let state = session.state.lock().unwrap();
        if state.patches.iter().any(|p| p.address == address && p.is_applied) {
            drop(state);
            emit_assemble_patch_error(
                session,
                app_handle_clone,
                "A patch already exists at this address. Undo it first.".to_string(),
            );
            return;
        }
    }

    let assembled = match joybug_core::assembler::assemble(arch, &assembly_text, address) {
        Ok(a) => a,
        Err(e) => {
            emit_assemble_patch_error(session, app_handle_clone, format!("Assembly failed: {}", e));
            return;
        }
    };

    let assembled_len = assembled.bytes.len();

    // disassemble_memory already handles breakpoint byte fixup, so this is safe
    // to call before suspending overlapping BPs.
    let original_disassembly;
    let (patched_bytes, patch_len) = if nop_pad {
        let original_insts = session
            .disassemble_memory(pid, address, 16, arch)
            .unwrap_or_default();

        original_disassembly = if !original_insts.is_empty() {
            format!("{} {}", original_insts[0].mnemonic, original_insts[0].op_str)
        } else {
            String::new()
        };

        let mut covered = 0usize;
        for inst in &original_insts {
            if covered >= assembled_len {
                break;
            }
            covered += inst.bytes.len();
        }

        if covered > assembled_len {
            let nop = nop_bytes(arch);
            let mut padded = assembled.bytes.clone();
            let remaining = covered - assembled_len;
            let mut filled = 0;
            while filled + nop.len() <= remaining {
                padded.extend_from_slice(nop);
                filled += nop.len();
            }
            // Residual bytes shouldn't happen for aligned ARM64 but stay safe.
            for _ in 0..(remaining - filled) {
                padded.push(0x90);
            }
            (padded, covered)
        } else {
            (assembled.bytes.clone(), assembled_len)
        }
    } else {
        original_disassembly = match session.disassemble_memory(pid, address, 1, arch) {
            Ok(insts) if !insts.is_empty() => {
                format!("{} {}", insts[0].mnemonic, insts[0].op_str)
            }
            _ => String::new(),
        };
        (assembled.bytes.clone(), assembled_len)
    };

    let gate = module_breakpoints::gate(&session.state);
    let _guard = gate.lock().unwrap();
    let suspended_bps = match suspend_overlapping_breakpoints(session, app_handle_clone, pid, address, patch_len) {
        Ok(traps) => traps,
        Err(error) => {
            emit_assemble_patch_error(session, app_handle_clone, error);
            return;
        }
    };

    let original_bytes = match session.read_memory(pid, address, patch_len) {
        Ok(b) => b,
        Err(e) => {
            error!("Failed to read original bytes at 0x{:X}: {}", address, e);
            restore_suspended_breakpoints(session, app_handle_clone, pid, &suspended_bps);
            emit_assemble_patch_error(
                session,
                app_handle_clone,
                format!("Failed to read original bytes: {}", e),
            );
            return;
        }
    };

    let (module_name, module_offset) = {
        let state = session.state.lock().unwrap();
        resolve_module_for_patch(&state, address)
    };

    if let Err(e) = session.write_memory(pid, address, patched_bytes.clone()) {
        error!("Failed to write patched bytes at 0x{:X}: {}", address, e);
        restore_suspended_breakpoints(session, app_handle_clone, pid, &suspended_bps);
        emit_assemble_patch_error(
            session,
            app_handle_clone,
            format!("Failed to write patched bytes: {}", e),
        );
        return;
    }

    restore_suspended_breakpoints(session, app_handle_clone, pid, &suspended_bps);

    let patch = PatchInfo {
        id: uuid::Uuid::new_v4().to_string(),
        address,
        module_name,
        module_offset,
        original_bytes,
        patched_bytes,
        assembly_text,
        original_disassembly,
        enabled: true,
        is_applied: true,
        group: None,
    };

    info!(
        "Applied patch at 0x{:X}: {} ({} bytes{})",
        address,
        patch.assembly_text,
        patch_len,
        if nop_pad && patch_len > assembled_len {
            format!(", {} NOP bytes padded", patch_len - assembled_len)
        } else {
            String::new()
        }
    );

    {
        let mut state = session.state.lock().unwrap();
        state.patches.push(patch);
    }

    persist_patches(&session.state);
    emit_patches_event(session, app_handle_clone, true);
}

pub(crate) fn process_undo_patch(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    patch_id: &str,
) {
    process_undo_patches(session, app_handle_clone, pid, std::slice::from_ref(&patch_id.to_string()));
}

pub(crate) fn process_undo_patches(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    patch_ids: &[String],
) {
    let gate = module_breakpoints::gate(&session.state);
    let _guard = gate.lock().unwrap();
    let patches_to_undo: Vec<PatchInfo> = {
        let state = session.state.lock().unwrap();
        state.patches.iter()
            .filter(|p| patch_ids.contains(&p.id))
            .cloned()
            .collect()
    };

    let mut removed = Vec::with_capacity(patches_to_undo.len());
    for patch in &patches_to_undo {
        if patch.is_applied && patch.address != 0 {
            let size = patch.original_bytes.len();
            let suspended_bps = match suspend_overlapping_breakpoints(session, app_handle_clone, pid, patch.address, size) {
                Ok(traps) => traps,
                Err(error) => {
                    warn!("{error}");
                    continue;
                }
            };
            if let Err(e) = session.write_memory(pid, patch.address, patch.original_bytes.clone()) {
                warn!("Failed to restore original bytes at 0x{:X}: {}", patch.address, e);
            } else {
                info!("Restored original bytes at 0x{:X}", patch.address);
            }
            restore_suspended_breakpoints(session, app_handle_clone, pid, &suspended_bps);
        }
        removed.push(&patch.id);
    }

    {
        let mut state = session.state.lock().unwrap();
        state.patches.retain(|p| !removed.contains(&&p.id));
    }

    persist_patches(&session.state);
    emit_patches_event(session, app_handle_clone, true);
}

/// Enable/disable one patch without persisting or emitting. Used both standalone
/// and inside the group flow, which persists/emits once at the end.
fn apply_enable_patch(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    patch_id: &str,
    enabled: bool,
) {
    let patch_info = {
        let state = session.state.lock().unwrap();
        state.patches.iter().find(|p| p.id == patch_id).cloned()
    };

    let Some(patch) = patch_info else { return; };

    // Pure metadata flip: nothing to write.
    if (enabled && patch.is_applied) || (!enabled && !patch.is_applied) || patch.address == 0 {
        let mut state = session.state.lock().unwrap();
        if let Some(p) = state.patches.iter_mut().find(|p| p.id == patch_id) {
            p.enabled = enabled;
        }
        return;
    }

    let bytes_to_write = if enabled { &patch.patched_bytes } else { &patch.original_bytes };
    let size = bytes_to_write.len();
    let suspended_bps = match suspend_overlapping_breakpoints(session, app_handle_clone, pid, patch.address, size) {
        Ok(traps) => traps,
        Err(error) => {
            warn!("{error}");
            return;
        }
    };
    let write_result = session.write_memory(pid, patch.address, bytes_to_write.clone());
    restore_suspended_breakpoints(session, app_handle_clone, pid, &suspended_bps);

    let mut state = session.state.lock().unwrap();
    let Some(p) = state.patches.iter_mut().find(|p| p.id == patch_id) else { return; };
    p.enabled = enabled;
    match write_result {
        Ok(()) => {
            p.is_applied = enabled;
            info!("{} patch at 0x{:X}", if enabled { "Enabled" } else { "Disabled" }, patch.address);
        }
        Err(e) => {
            warn!("Failed to {} patch at 0x{:X}: {}", if enabled { "enable" } else { "disable" }, patch.address, e);
        }
    }
}

pub(crate) fn process_enable_patch(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    event: &joybug_core::protocol_io::DebugEvent,
    patch_id: &str,
    enabled: bool,
) {
    let gate = module_breakpoints::gate(&session.state);
    let _guard = gate.lock().unwrap();
    apply_enable_patch(session, app_handle_clone, event.pid(), patch_id, enabled);
    persist_patches(&session.state);
    emit_patches_event(session, app_handle_clone, true);
}

pub(crate) fn process_update_patch(
    session: &DebugSession,
    app_handle_clone: &Option<AppHandle>,
    patch_id: &str,
    group: Option<String>,
) {
    // Metadata-only, so the state-only path is the whole operation.
    if let Some(handle) = app_handle_clone {
        update_patch_offline(&session.state, handle, patch_id, group);
    }
}

pub(crate) fn process_enable_patch_group(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    event: &joybug_core::protocol_io::DebugEvent,
    group: &str,
    enabled: bool,
) {
    let gate = module_breakpoints::gate(&session.state);
    let _guard = gate.lock().unwrap();
    let patch_ids: Vec<String> = {
        let state = session.state.lock().unwrap();
        state.patches.iter()
            .filter(|p| p.group.as_deref() == Some(group))
            .map(|p| p.id.clone())
            .collect()
    };
    let pid = event.pid();
    for patch_id in patch_ids {
        apply_enable_patch(session, app_handle_clone, pid, &patch_id, enabled);
    }
    persist_patches(&session.state);
    emit_patches_event(session, app_handle_clone, true);
}

/// Re-apply patches for a newly loaded module.
///
/// MUST run before reapply_breakpoints_for_module so patches see real binary bytes
/// (not 0xCC) when reading original_bytes, and so breakpoints then store patched
/// bytes as their own originals.
pub(crate) fn reapply_patches_for_module(
    session: &mut DebugSession,
    pid: u32,
    module_name: &str,
    module_base: u64,
) {
    // Snapshot everything we need in one lock so the IPC loop doesn't re-lock per patch.
    let (pending, run) = {
        let state = session.state.lock().unwrap();
        let pending = state.patches.iter()
            .filter(|p| !p.is_applied && state.module_names().equal(&p.module_name, module_name))
            .map(|p| (p.id.clone(), module_base + p.module_offset, p.enabled, p.patched_bytes.clone()))
            .collect::<Vec<_>>();
        if pending.is_empty() { return; }
        (pending, state.activity.clone())
    };
    let mut activity = None;

    // Per-patch IPC, no locks held.
    let mut results: Vec<(String, u64, Option<Vec<u8>>, bool)> = Vec::with_capacity(pending.len());
    for (patch_id, addr, enabled, patched_bytes) in pending {
        if !enabled {
            results.push((patch_id, addr, None, false));
            continue;
        }
        // Disabled rows only refresh their address; only a replay writes bytes.
        activity.get_or_insert_with(|| run.begin(crate::activity::ActivityKind::SavedPatches));
        let fresh_original = session.read_memory(pid, addr, patched_bytes.len()).ok();
        let written = session.write_memory(pid, addr, patched_bytes).is_ok();
        results.push((patch_id, addr, fresh_original, written));
    }

    // Single lock to commit all results.
    let mut state = session.state.lock().unwrap();
    for (patch_id, addr, fresh_original, written) in results {
        let Some(p) = state.patches.iter_mut().find(|p| p.id == patch_id) else { continue; };
        p.address = addr;
        if let Some(bytes) = fresh_original {
            p.original_bytes = bytes;
        }
        if written {
            p.is_applied = true;
            info!("Re-applied patch {} at 0x{:X}", p.id, addr);
        } else if !p.enabled {
            info!("Resolved address for disabled patch {} at 0x{:X}", p.id, addr);
        }
    }
    // This runs before the runner's pause broadcast (which doesn't bump); mark
    // the change here so listeners refresh for the newly applied patches.
    state.patches_revision += 1;
}

/// Max contiguous bytes a single "restore original image bytes" writes. Bounds
/// the blast radius so an accidental restore can't rewrite a large region.
/// Shared with the whole-image scan's run splitter so one Image Patches row
/// always maps to one restorable run.
pub(crate) const MAX_RESTORE_BYTES: usize = 64;

/// Don't expand a raw restore into bytes the scan couldn't compare. A trap
/// placed on the selected byte since the scan makes that byte unknown too.
fn unmasked_window(
    address: u64, mut window: std::ops::Range<u64>, traps: impl Iterator<Item = std::ops::Range<u64>>,
) -> Option<std::ops::Range<u64>> {
    for trap in traps {
        if trap.end <= address {
            window.start = window.start.max(trap.end);
        } else if trap.start > address {
            window.end = window.end.min(trap.start);
        } else {
            return None;
        }
    }
    Some(window)
}

#[test]
fn image_patches_restore_cannot_touch_an_adjacent_or_newly_masked_edit() {
    assert_eq!(unmasked_window(8, 0..20, [4..8, 12..16].into_iter()), Some(8..12));
    assert_eq!(unmasked_window(9, 0..20, [8..12].into_iter()), None);
}

/// Restore the original on-disk image bytes for the modified run containing
/// `address`. Used for in-memory modifications that aren't tracked UI patches
/// (external hooks, self-modifying code). Determines the contiguous differing
/// range around `address` (bounded, never crossing outside the read window),
/// stops at software traps, writes the original bytes, and refreshes.
pub(crate) fn process_restore_image_bytes(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    address: u64,
) {
    // A tracked UI patch covering this address must be undone through the patch
    // machinery (which flips is_applied and repersists) — a raw image restore
    // would rewrite the bytes but leave the record applied, so the patch would
    // silently come back via reapply_patches_for_module on the next start.
    let covering_patch = {
        let state = session.state.lock().unwrap();
        state
            .patches
            .iter()
            .find(|p| {
                p.is_applied
                    && p.address != 0
                    && address >= p.address
                    && address < p.address + p.patched_bytes.len() as u64
            })
            .map(|p| p.id.clone())
    };
    if let Some(patch_id) = covering_patch {
        process_undo_patch(session, app_handle_clone, pid, &patch_id);
        return;
    }

    // Locate (lazily building) the original image covering this address. The
    // covering module is resolved from the session's module list rather than
    // going straight to the cache, so a non-invasive `Open` session — which has
    // no debug events to populate `state.modules` — still finds its image. Only
    // the one covering module is built; a whole-list build here would read every
    // loaded DLL off disk just to restore a handful of bytes.
    let work = super::image_cache::ImageWork::Independent(session.state.lock().unwrap().activity.id());
    let covering: Vec<(u64, String)> = crate::session::helpers::modules_or_enumerate(session, pid)
        .into_iter()
        .filter(|m| m.contains(address))
        .map(|m| (m.base, m.name))
        .collect();
    let images = match crate::session::image_cache::ensure_all_and_snapshot_images(&session.state, &covering, work) {
        Ok(images) => images,
        Err(error) => { emit_assemble_patch_error(session, app_handle_clone, error); return; }
    };
    let Some(image) = images
        .iter()
        .find(|im| !im.unavailable && im.contains(address) && im.is_code(address))
    else {
        warn!("Restore image bytes: no original image for 0x{:X}", address);
        emit_assemble_patch_error(
            session,
            app_handle_clone,
            "No original image available for this address.".to_string(),
        );
        return;
    };

    // Read a window around the address and diff against the image to find the
    // contiguous modified run. The window bounds the maximum restore size, and
    // is clamped to the code range holding the address: the image serves bytes
    // from one section at a time, and ELF code sections (`.init`, `.plt`,
    // `.text`) are small enough that an unclamped window would straddle them.
    let mut window_start = address.saturating_sub((MAX_RESTORE_BYTES - 1) as u64);
    let mut window_end = address.saturating_add(MAX_RESTORE_BYTES as u64);
    if let Some((lo, hi)) = image
        .comparable_code_ranges()
        .into_iter()
        .map(|(s, e)| (image.base() + s as u64, image.base() + e as u64))
        .find(|(s, e)| address >= *s && address < *e)
    {
        window_start = window_start.max(lo);
        window_end = window_end.min(hi);
    }
    let gate = module_breakpoints::gate(&session.state);
    let _guard = gate.lock().unwrap();
    let Some(window) = unmasked_window(
        address, window_start..window_end,
        software_traps(&session.state.lock().unwrap()).map(|(_, range)| range),
    ) else { return; };
    let window_start = window.start;
    let window_len = (window.end - window.start) as usize;
    let live = match session.read_memory(pid, window_start, window_len) {
        Ok(b) => b,
        Err(e) => {
            warn!("Restore image bytes: read failed at 0x{:X}: {}", window_start, e);
            emit_assemble_patch_error(session, app_handle_clone, format!("Failed to read memory: {}", e));
            return;
        }
    };
    let Some(orig_window) = image.bytes_at(window_start, live.len()) else {
        warn!("Restore image bytes: image window out of range at 0x{:X}", window_start);
        return;
    };

    // Index of `address` within the window; walk outward over differing bytes.
    let anchor = (address - window_start) as usize;
    if anchor >= live.len() || live[anchor] == orig_window[anchor] {
        // Nothing differs at the anchor (already restored, or the row's first
        // byte matches). Nothing to do.
        debug!("Restore image bytes: no diff at anchor 0x{:X}", address);
        return;
    }
    let mut end = anchor + 1;
    while end < live.len() && live[end] != orig_window[end] && end - anchor < MAX_RESTORE_BYTES {
        end += 1;
    }
    let mut start = anchor;
    while start > 0 && live[start - 1] != orig_window[start - 1] && end - start < MAX_RESTORE_BYTES {
        start -= 1;
    }

    let restore_addr = window_start + start as u64;
    let restore_bytes = orig_window[start..end].to_vec();
    let size = restore_bytes.len();

    match session.write_memory(pid, restore_addr, restore_bytes) {
        Ok(()) => info!("Restored {} original image bytes at 0x{:X}", size, restore_addr),
        Err(e) => warn!("Failed to restore image bytes at 0x{:X}: {}", restore_addr, e),
    }

    // The patch list is unchanged, but patches-updated is the event the assembly
    // view already listens to for a disassembly refresh — reuse it so the
    // restored bytes (and cleared is_patched flag) show without a new channel.
    emit_patches_event(session, app_handle_clone, true);
}

pub(crate) fn deactivate_patches_for_module(
    state: &mut SessionStateUI,
    module_name: &str,
) {
    let mut deactivated = false;
    let names = state.module_names();
    for patch in &mut state.patches {
        if names.equal(&patch.module_name, module_name) && patch.is_applied {
            patch.is_applied = false;
            patch.address = 0;
            deactivated = true;
            info!("Deactivated patch {} (module {} unloaded)", patch.id, module_name);
        }
    }
    // Mutation without an emit of its own — the runner's pause broadcast
    // follows; bump so that broadcast is seen as a change.
    if deactivated {
        state.patches_revision += 1;
    }
}
