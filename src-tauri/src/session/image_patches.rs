//! Whole-image patch scan for the Image Patches window: diff every loaded
//! module's executable sections against its original on-disk image and report
//! the modified runs (user patches, external hooks, self-modifying code).

use std::cell::OnceCell;
use std::collections::HashMap;
use std::ops::Range;

use joybug_core::interfaces::{Architecture, DisassemblerProvider, Instruction, ModuleSymbol, ResolvedSymbol};
use joybug_core::pe_types::ModuleExtraInfo;
use joybug_core::windows_platform::disassembler::CapstoneDisassembler;
use tauri::{AppHandle, Emitter};
use tracing::{debug, error, warn};

use super::disassembly::{append_instruction, applied_patch_ranges};
use super::helpers::{format_symbol, hex_join, module_image_keys, module_short_name, modules_or_enumerate};
use super::image_cache::ensure_all_and_snapshot_images;
use super::patches::{software_traps, MAX_RESTORE_BYTES};
use super::types::{DebugSession, ImagePatchEntry, ImagePatchesResult};

/// Bytes read per memory request while diffing a section. Large, because a big
/// module is hundreds of megabytes of code and every request is a round trip;
/// a chunk that fails to read is skipped whole.
const CHUNK_SIZE: usize = 0x40000;
/// A longer contiguous modified region splits into runs of the restore
/// command's bound, so one entry maps to one restorable run.
const MAX_RUN_BYTES: usize = MAX_RESTORE_BYTES;
/// Scan stops (and the result is flagged `capped`) past this many entries — a
/// repacked/JIT-patched module would otherwise produce thousands of rows.
const MAX_ENTRIES: usize = 512;
/// Same prefix budget as the core's backward listing.
const MAX_ANCHOR_SPAN: u64 = 8192;

struct Boundaries<'a> {
    arch: Architecture,
    base: u64,
    section: Range<u64>,
    info: Option<&'a ModuleExtraInfo>,
}

impl Boundaries<'_> {
    /// The offset and RVA must identify the same module base, even when the
    /// resolver reports a short module name shared by multiple images.
    fn symbol_start(&self, address: u64, symbol: &ModuleSymbol, offset: u64) -> Option<u64> {
        let start = address.checked_sub(offset)?;
        (symbol.is_function && start.checked_sub(self.base) == Some(symbol.rva as u64))
            .then_some(start)
    }

    fn runtime_bounds(&self, address: u64) -> Option<(u32, u32)> {
        self.info?.runtime_function_bounds((address - self.base) as u32)
    }

    /// A trusted decode start and the first byte that needs a new anchor.
    fn window(&self, address: u64, symbol: Option<u64>) -> Option<Range<u64>> {
        if self.arch == Architecture::Arm64 {
            let start = address & !3;
            return self.section.contains(&start).then_some(start..self.section.end);
        }

        let rva = (address - self.base) as u32;
        let eligible = |start: &u64| {
            *start >= self.section.start && address - start <= MAX_ANCHOR_SPAN
        };
        if let Some((lo, hi)) = self.runtime_bounds(address) {
            let start = self.base + lo as u64;
            let anchor = Some(start).filter(eligible)
                .or_else(|| symbol.filter(|s| *s >= start && eligible(s)))?;
            return Some(anchor..self.section.end.min(self.base + hi as u64));
        }

        let start = symbol.filter(eligible)?;
        let mut end = self.section.end;
        if let Some(functions) = self.info.and_then(|info| info.runtime_functions.as_deref()) {
            let next = functions.partition_point(|f| f.BeginAddress <= rva);
            // A preceding function that already ended cannot anchor a gap.
            if next > 0 && self.base + functions[next - 1].EndAddress as u64 > start {
                return None;
            }
            if let Some(f) = functions.get(next) {
                end = end.min(self.base + f.BeginAddress as u64);
            }
        }
        Some(start..end)
    }

    fn split_run(
        &self, index: usize, run: &DiffRun, mut symbol: Option<u64>, pieces: &mut Vec<Piece>,
        symbols_in_range: impl FnOnce(u64, u64) -> Vec<ResolvedSymbol>,
    ) {
        let Some(mut window) = self.window(run.address, symbol) else { return; };
        // A leaf may have no unwind entry. Inspect only the run and its decode
        // tail, and only when unwind bounds don't already cover the whole run.
        let mut functions = Vec::new();
        if self.arch != Architecture::Arm64
            && (window.end < run.end() || self.runtime_bounds(run.address).is_none())
        {
            let from = run.address + 1;
            let end = self.section.end.min(run.end() + (self.arch.max_instruction_len() - 1) as u64);
            if from < end {
                functions = symbols_in_range(from, end - from);
                functions.retain(|s| s.is_function && s.va.checked_sub(self.base) == Some(s.rva as u64)
                    && self.runtime_bounds(s.va).is_none());
                functions.dedup_by_key(|s| s.va);
            }
        }
        let first = pieces.len();
        let mut start = run.address;
        let mut functions = functions.iter().peekable();
        loop {
            if let Some(next) = functions.peek() {
                window.end = window.end.min(next.va);
            }
            let end = run.end().min(window.end);
            pieces.push(Piece { index, window, changed: start..end });
            if end == run.end() { break; }
            start = end;
            symbol = functions.next_if(|s| s.va == start).map(|s| s.va);
            let Some(next) = self.window(start, symbol) else {
                // A partial description would misrepresent the restorable run.
                pieces.truncate(first);
                break;
            };
            window = next;
        }
    }
}

/// A run can cross a function boundary, and multiple runs can share one
/// instruction. Split for decoding only, never for display or restore.
struct Piece {
    index: usize,
    window: Range<u64>,
    changed: Range<u64>,
}

#[derive(Default)]
struct Preview {
    address: Option<u64>,
    text: String,
    failed: bool,
}

impl Preview {
    fn append(&mut self, rows: &[Instruction], changed: &Range<u64>) {
        if self.failed { return; }
        let first = rows.partition_point(|i| i.address + i.size as u64 <= changed.start);
        let end = rows.partition_point(|i| i.address < changed.end);
        let covering = &rows[first..end];
        if covering.last().is_none_or(|i| i.address + (i.size as u64) < changed.end) {
            self.failed = true;
            return;
        }
        self.address.get_or_insert(covering[0].address);
        for inst in covering {
            append_instruction(&mut self.text, inst);
        }
    }

    fn finish(self) -> (Option<u64>, String) {
        if self.failed || self.address.is_none() {
            (None, "Disassembly unavailable".into())
        } else {
            (self.address, self.text)
        }
    }
}

#[derive(Default)]
struct Previews {
    original: Preview,
    current: Preview,
}

/// Only the uninterrupted prefix is evidence of instruction boundaries.
fn decode(disasm: &CapstoneDisassembler, arch: Architecture, start: u64, bytes: &[u8]) -> Vec<Instruction> {
    let mut rows = disasm.disassemble(arch, bytes, start, bytes.len()).unwrap_or_default();
    let mut next = start;
    for (index, row) in rows.iter().enumerate() {
        if row.is_invalid || row.address != next {
            rows.truncate(index);
            break;
        }
        next += row.size as u64;
    }
    rows
}

struct DiffRun {
    address: u64,
    original: Vec<u8>,
    current: Vec<u8>,
}

impl DiffRun {
    fn end(&self) -> u64 {
        self.address + self.current.len() as u64
    }
}

/// One comparable section, in scan order. Only inside `known` does absence
/// of a diff mean that a live byte matched the image.
#[derive(Default)]
struct SectionDiff {
    known: Vec<Range<u64>>,
    runs: Vec<DiffRun>,
}

impl SectionDiff {
    /// Split around software traps, even when the trap bytes match disk or
    /// straddle two reads. The debugger's saved bytes aren't in this snapshot.
    fn compare(
        &mut self, va: u64, original: &[u8], live: &[u8], traps: &[Range<u64>], limit: usize,
    ) -> bool {
        let end = va + live.len() as u64;
        let mut from = va;
        let first = traps.partition_point(|trap| trap.end <= va);
        for trap in traps[first..].iter().take_while(|trap| trap.start < end) {
            if from < trap.start {
                let slice = (from - va) as usize..(trap.start - va) as usize;
                if self.record(from, &original[slice.clone()], &live[slice], limit) {
                    return true;
                }
            }
            from = from.max(trap.end);
        }
        if from >= end { return false; }
        let offset = (from - va) as usize;
        self.record(from, &original[offset..], &live[offset..], limit)
    }

    /// Returns true at the first omitted change, not at the last allowed run:
    /// unchanged bytes following that run are still valid decode context.
    fn record(&mut self, va: u64, original: &[u8], live: &[u8], limit: usize) -> bool {
        let end = va + live.len() as u64;
        if let Some(last) = self.known.last_mut().filter(|last| last.end == va) {
            last.end = end;
        } else {
            self.known.push(va..end);
        }
        if original == live { return false; }

        for (i, (&before, &after)) in original.iter().zip(live).enumerate() {
            if before == after { continue; }
            let address = va + i as u64;
            if let Some(run) = self.runs.last_mut().filter(|r| r.end() == address && r.current.len() < MAX_RUN_BYTES) {
                run.original.push(before);
                run.current.push(after);
            } else if self.runs.len() < limit {
                self.runs.push(DiffRun { address, original: vec![before], current: vec![after] });
            } else {
                self.known.last_mut().unwrap().end = address;
                return true;
            }
        }
        false
    }

    /// Reconstruct only the compared prefix of a bounded image window.
    fn live_bytes(&self, start: u64, original: &[u8]) -> Option<Vec<u8>> {
        let interval = self.known.get(self.known.partition_point(|r| r.end <= start))?;
        if start < interval.start { return None; }
        let end = interval.end.min(start + original.len() as u64);
        let mut live = original[..(end - start) as usize].to_vec();
        let first = self.runs.partition_point(|run| run.end() <= start);
        for run in self.runs[first..].iter().take_while(|run| run.address < end) {
            let from = start.max(run.address);
            let to = end.min(run.end());
            let dest = (from - start) as usize..(to - start) as usize;
            let src = (from - run.address) as usize..(to - run.address) as usize;
            live[dest].copy_from_slice(&run.current[src]);
        }
        Some(live)
    }

    fn previews<'a>(
        &self, pieces: &[Piece], arch: Architecture, disasm: Option<&CapstoneDisassembler>,
        bytes_at: impl Fn(u64, usize) -> Option<&'a [u8]>,
        cancel: &crate::commands::Cancel,
    ) -> Vec<Previews> {
        let mut previews: Vec<_> = self.runs.iter().map(|_| Previews::default()).collect();
        let Some(disasm) = disasm else { return previews; };

        for group in pieces.chunk_by(|a, b| a.window == b.window) {
            if cancel.is_cancelled() { break; }
            let window = &group[0].window;
            let last = group.last().unwrap().changed.end;
            let end = window.end.min(last + (arch.max_instruction_len() - 1) as u64);
            let start = window.start;
            let original = bytes_at(start, (end - start) as usize);
            let disk_rows = original.map(|b| decode(disasm, arch, start, b)).unwrap_or_default();
            let live_rows = original.and_then(|b| self.live_bytes(start, b))
                .map(|b| decode(disasm, arch, start, &b)).unwrap_or_default();
            for piece in group {
                let preview = &mut previews[piece.index];
                preview.original.append(&disk_rows, &piece.changed);
                preview.current.append(&live_rows, &piece.changed);
            }
        }
        previews
    }
}

/// Both transport setup and the comparison itself can fail. Publish one wire
/// shape; the view already knows whether its target is managed.
pub(crate) fn emit_scan_failure(app: &AppHandle, session_id: &str, run_id: u64, error: &str) {
    #[derive(Clone, serde::Serialize)]
    struct Failure<'a> { session_id: &'a str, run_id: u64, error: &'a str }
    let _ = app.emit("image-patches-scan-failed", Failure { session_id, run_id, error });
}

/// Diff every loaded module's executable sections against its on-disk image
/// and emit the modified runs on `image-patches-updated`. Active software
/// breakpoints (including the full ARM64 trap) are excluded from the
/// diff; tracked user patches are included and flagged `tracked`.
///
/// Reads every module's code out of the target — seconds for a large one — so
/// it never runs on the session thread: the caller is a background job with
/// its own connection (`commands::scan_image_patches`), for a paused session
/// as much as for a running or non-invasive `Open` one (which has neither
/// breakpoints nor tracked patches, so those sets come back empty).
///
/// `cancel` is checked between reads; a cancelled scan emits nothing (the
/// request that superseded it will).
pub(crate) fn process_scan_image_patches(
    session: &mut DebugSession,
    app_handle_clone: &Option<AppHandle>,
    pid: u32,
    run_id: u64,
    cancel: &crate::commands::Cancel,
) {
    let arch = crate::commands::get_session_arch(&session.state);
    let mut span = crate::telemetry::span("app.image_patch_scan");
    let mut bytes_read = 0u64;
    let mut reads = 0u64;

    let (session_id, mut traps, patch_ranges, guest) = {
        let state = session.state.lock().unwrap();
        if state.activity.id() != run_id { return; }
        let bps: Vec<_> = software_traps(&state).map(|(_, trap)| trap).collect();
        (state.id.clone(), bps, applied_patch_ranges(&state), state.guest_lifecycle.active_run())
    };

    traps.sort_unstable_by_key(|trap| trap.start);
    let session_state = session.state.clone();
    let fail = |error: &str| {
        if !cancel.is_cancelled() && !guest.as_ref().is_some_and(|run| run.is_cancelled())
            && session_state.lock().unwrap().activity.id() == run_id {
            if let Some(h) = app_handle_clone {
                emit_scan_failure(h, &session_id, run_id, error);
            }
        }
    };

    let modules = if guest.is_some() {
        match session.list_modules(pid) {
            Ok(modules) if !modules.is_empty() => modules,
            Ok(_) => { fail("Guest module inventory is empty"); return; }
            Err(error) => { fail(&format!("Cannot list guest modules: {error}")); return; }
        }
    } else { modules_or_enumerate(session, pid) };
    let module_names: HashMap<u64, String> = modules
        .iter()
        .map(|m| (m.base, module_short_name(&m.name)))
        .collect();

    // Ensure every loaded module has an image entry, then take one snapshot.
    let images = match ensure_all_and_snapshot_images(
        &session.state, &module_image_keys(&modules), super::image_cache::ImageWork::Included(run_id),
    ) {
        Ok(images) => images,
        Err(error) => {
            fail(&error);
            return;
        }
    };

    let disasm = match CapstoneDisassembler::new() {
        Ok(d) => Some(d),
        Err(e) => {
            error!("Image patch scan: disassembler init failed: {:?}", e);
            None
        }
    };

    let mut entries = Vec::new();
    let mut capped = false;

    span.attr("modules", images.iter().filter(|im| !im.unavailable).count() as u64);
    'scan: for image in images.iter().filter(|im| !im.unavailable) {
        // One lookup per affected image, including negative results.
        let metadata = OnceCell::new();
        for (start_rva, end_rva) in image.comparable_code_ranges() {
            let range_start = image.base() + start_rva as u64;
            let mut va = range_start;
            let range_end = image.base() + end_rva as u64;
            let mut diff = SectionDiff::default();
            while va < range_end {
                if cancel.is_cancelled() {
                    span.attr("cancelled", 1);
                    return;
                }
                let len = CHUNK_SIZE.min((range_end - va) as usize);
                reads += 1;
                let live = match session.read_memory(pid, va, len) {
                    Ok(b) => b,
                    Err(e) => {
                        if guest.is_some() { fail(&format!("Cannot compare guest memory at {va:#x}: {e}")); return; }
                        warn!("Image patch scan: read failed at 0x{:X}: {}", va, e);
                        va += len as u64;
                        continue;
                    }
                };
                // A short read still gets compared; the loop then resumes at the
                // first unread byte instead of skipping the chunk's remainder.
                let cmp_len = live.len().min(len);
                if guest.is_some() && cmp_len == 0 { fail("Guest memory unavailable during image comparison"); return; }
                bytes_read += cmp_len as u64;
                let advance = if cmp_len > 0 { cmp_len } else { len };
                let Some(orig) = image.bytes_at(va, cmp_len) else {
                    if guest.is_some() { fail(&format!("No original guest image bytes at {va:#x}")); return; }
                    va += advance as u64;
                    continue;
                };

                if diff.compare(va, orig, &live[..cmp_len], &traps, MAX_ENTRIES - entries.len()) {
                    capped = true;
                    break;
                }
                va += advance as u64;
            }

            if diff.runs.is_empty() {
                if capped { break 'scan; }
                continue;
            }
            if cancel.is_cancelled() { return; }
            let bounds = Boundaries {
                arch,
                base: image.base(),
                section: range_start..range_end,
                info: if arch == Architecture::Arm64 {
                    None
                } else {
                    metadata.get_or_init(|| {
                        if let Some(bytes) = image.elf_bytes() {
                            // Never reopen a guest path, or make the server parse
                            // an ELF under the platform lock.
                            let name = module_names.get(&image.base())?;
                            joybug_core::elf::info::module_extra_info_from_bytes(bytes, name.as_ref()).ok()
                        } else {
                            session.get_module_extra_info(pid, image.base()).ok()
                        }
                    }).as_ref()
                },
            };
            let mut pieces = Vec::new();
            let mut symbols = Vec::with_capacity(diff.runs.len());
            for (index, run) in diff.runs.iter().enumerate() {
                if cancel.is_cancelled() { return; }
                let (symbol, start) = match session.resolve_address_to_symbol(pid, run.address) {
                    Ok((Some(m), Some(s), Some(o))) => (
                        Some(format_symbol(&m, &s.name, o)),
                        bounds.symbol_start(run.address, &s, o),
                    ),
                    _ => (None, None),
                };
                bounds.split_run(index, run, start, &mut pieces, |from, len| {
                    session.symbols_in_range(pid, from, len, MAX_ENTRIES).unwrap_or_default()
                });
                symbols.push(symbol);
            }
            let previews = diff.previews(
                &pieces, arch, disasm.as_ref(), |address, len| image.bytes_at(address, len), cancel,
            );
            for ((run, symbol), preview) in diff.runs.iter().zip(symbols).zip(previews) {
                let (instruction, current_disasm) = preview.current.finish();
                entries.push(ImagePatchEntry {
                    address: format!("{:#X}", run.address),
                    instruction_address: instruction.map(|address| format!("{address:#X}")),
                    module: module_names.get(&image.base()).cloned().unwrap_or_else(|| "unknown".into()),
                    rva: format!("{:#X}", run.address - image.base()),
                    symbol,
                    original_bytes: hex_join(&run.original),
                    current_bytes: hex_join(&run.current),
                    original_disasm: preview.original.finish().1,
                    current_disasm,
                    tracked: patch_ranges.iter().any(|&(start, end)| run.address < end && run.end() > start),
                });
            }
            if capped { break 'scan; }
        }
    }
    if guest.is_some() && bytes_read == 0 { fail("No guest executable image bytes were compared"); return; }

    debug!("Image patch scan: {} modified runs (capped={})", entries.len(), capped);
    span.attr("reads", reads);
    span.attr("bytes", bytes_read);
    span.attr("runs", entries.len() as u64);

    if cancel.is_cancelled() {
        span.attr("cancelled", 1);
        return;
    }
    if let Some(ref handle) = app_handle_clone {
        if session.state.lock().unwrap().activity.id() != run_id { return; }
        if let Some(run) = &guest {
            let state = session.state.lock().unwrap();
            if !state.guest_lifecycle.active_run().is_some_and(|r| std::sync::Arc::ptr_eq(&r, run)) { return; }
            if images.iter().any(|image| !state.original_images.get(&image.base()).is_some_and(|current| std::sync::Arc::ptr_eq(image, current))) {
                drop(state);
                fail("Guest module unloaded during comparison"); return;
            }
        }
        let payload = ImagePatchesResult { session_id, run_id, patches: entries, capped };
        if let Err(e) = handle.emit("image-patches-updated", &payload) {
            error!("Failed to emit image-patches-updated event: {}", e);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Architecture::{Arm64, X64, X86};

    const UNAVAILABLE: &str = "Disassembly unavailable";

    fn compare(original: &[u8], live: &[u8]) -> SectionDiff {
        let mut diff = SectionDiff::default();
        diff.compare(0, &original[..live.len()], live, &[], MAX_ENTRIES);
        diff
    }

    fn previews(diff: &SectionDiff, disk: &[u8], arch: Architecture, anchor: Option<u64>) -> Vec<Previews> {
        let bounds = Boundaries { arch, base: 0, section: 0..disk.len() as u64, info: None };
        let mut pieces = Vec::new();
        for (i, run) in diff.runs.iter().enumerate() {
            bounds.split_run(i, run, anchor, &mut pieces, |_, _| Vec::new());
        }
        diff.previews(&pieces, arch, Some(&CapstoneDisassembler::new().unwrap()),
            |va, len| disk.get(va as usize..va as usize + len), &Default::default())
    }

    #[test]
    fn separated_immediate_edits_share_the_complete_operand_across_reads() {
        let disk = [0x55, 0xb8, 0x11, 0x22, 0x33, 0x44];
        let mut diff = compare(&disk, &[0x55, 0xb8, 0xaa]);
        diff.compare(3, &disk[3..], &[0x22, 0xbb, 0x44], &[], MAX_ENTRIES);
        assert_eq!(diff.runs.iter().map(|r| r.address).collect::<Vec<_>>(), [2, 4]);
        for row in previews(&diff, &disk, X64, Some(0)) {
            assert_eq!(row.original.finish().1, "mov eax, 0x44332211");
            assert_eq!(row.current.finish(), (Some(1), "mov eax, 0x44bb22aa".into()));
        }
    }

    #[test]
    fn length_change_covers_different_numbers_of_instructions() {
        let disk = [0xb8, 0x11, 0x22, 0x33, 0x44];
        let mut diff = compare(&disk, &[0x90; 2]);
        diff.compare(2, &disk[2..], &[0x90; 3], &[], MAX_ENTRIES);
        assert_eq!(diff.runs.len(), 1);
        let row = previews(&diff, &disk, X86, Some(0)).pop().unwrap();
        assert_eq!(row.original.finish().1, "mov eax, 0x44332211");
        assert_eq!(row.current.finish().1, "nop; nop; nop; nop; nop");

        let disk = [0xc3; MAX_RUN_BYTES + 1];
        let diff = compare(&disk, &[0x90; MAX_RUN_BYTES + 1]);
        let mut rows = previews(&diff, &disk, X64, Some(0));
        assert_eq!(rows.pop().unwrap().current.finish(), (Some(MAX_RUN_BYTES as u64), "nop".into()));
        assert_eq!(rows.pop().unwrap().current.finish().1, ["nop"; MAX_RUN_BYTES].join("; "));
    }

    #[test]
    fn arm64_interior_byte_uses_aligned_word_after_a_masked_trap() {
        // add x0, x0, #1 -> #2; the preceding trapped word straddles two reads.
        let disk = [0x1f, 0x20, 0x03, 0xd5, 0, 4, 0, 0x91];
        let mut diff = SectionDiff::default();
        diff.compare(0, &disk[..2], &[0, 0], &[0..4], MAX_ENTRIES);
        diff.compare(2, &disk[2..], &[0x20, 0xd4, 0, 8, 0, 0x91], &[0..4], MAX_ENTRIES);
        assert_eq!(diff.runs.len(), 1);
        assert_eq!(diff.runs[0].address, 5);
        let row = previews(&diff, &disk, Arm64, None).pop().unwrap();
        assert_eq!(row.original.finish().1, "add x0, x0, #1");
        assert_eq!(row.current.finish(), (Some(4), "add x0, x0, #2".into()));
    }

    #[test]
    fn only_complete_instructions_are_shown_at_section_and_read_ends() {
        let disk = [0x90, 0xc3];
        let row = previews(&compare(&disk, &[0x90, 0x90]), &disk, X64, Some(0)).pop().unwrap();
        assert_eq!(row.current.finish(), (Some(1), "nop".into()));
        assert_eq!(row.original.finish().1, "ret");

        let disk = [0xc3, 0x11, 0x22, 0x33, 0x44];
        let row = previews(&compare(&disk, &[0xb8]), &disk, X64, Some(0)).pop().unwrap();
        assert_eq!(row.original.finish().1, "ret");
        assert_eq!(row.current.finish(), (None, UNAVAILABLE.into()));

        let disk = [0x90, 0xb8];
        let row = previews(&compare(&disk, &[0xc3, 0xc3]), &disk, X64, Some(0)).pop().unwrap();
        assert_eq!(row.original.finish().1, UNAVAILABLE);
        assert_eq!(row.current.finish(), (Some(0), "ret; ret".into()));
    }

    #[test]
    fn no_x86_guess_without_an_eligible_function() {
        let disk = [0x90, 0x90];
        let diff = compare(&disk, &[0x90, 0xc3]);
        let row = previews(&diff, &disk, X64, None).pop().unwrap();
        assert_eq!(row.original.finish().1, UNAVAILABLE);
        assert_eq!(row.current.finish(), (None, UNAVAILABLE.into()));

        let bounds = Boundaries { arch: X86, base: 0x1000, section: 0x1100..0x4000, info: None };
        let mut symbol = ModuleSymbol { name: "f".into(), rva: 0x100, is_function: true };
        assert_eq!(bounds.symbol_start(0x1103, &symbol, 3), Some(0x1100));
        assert_eq!(bounds.symbol_start(0x2103, &symbol, 3), None);
        symbol.is_function = false;
        assert_eq!(bounds.symbol_start(0x1103, &symbol, 3), None);
        assert_eq!(bounds.window(0x1103, Some(0x10ff)), None);
        assert_eq!(bounds.window(0x3101, Some(0x1100)), None);
    }

    #[test]
    fn holes_traps_and_invalid_prefixes_do_not_resynchronize_at_the_change() {
        let disk = [0x90; 20];
        let mut hole = compare(&disk, &[0x90]);
        hole.compare(2, &disk[2..3], &[0xc3], &[], MAX_ENTRIES);
        let mut masked = SectionDiff::default();
        masked.compare(0, &disk[..3], &[0x90, 0xcc, 0xc3], &[1..2], MAX_ENTRIES);
        let invalid = compare(&disk, &[0x06, 0x90, 0xc3]); // push es is invalid in long mode
        let row = previews(&invalid, &disk, X64, Some(0)).pop().unwrap();
        assert_eq!(row.current.finish(), (None, UNAVAILABLE.into()));
        for diff in [hole, masked] {
            assert_eq!(diff.runs.len(), 1);
            let row = previews(&diff, &disk, X64, Some(0)).pop().unwrap();
            assert_eq!(row.original.finish().1, "nop");
            assert_eq!(row.current.finish(), (None, UNAVAILABLE.into()));
            let row = previews(&diff, &disk, X64, Some(2)).pop().unwrap();
            assert_eq!(row.current.finish(), (Some(2), "ret".into()));
        }
    }

    #[test]
    fn adjacent_functions_cannot_supply_each_others_missing_tail() {
        // Two adjacent function ranges, one restorable run. The live mov
        // would decode only if allowed to consume the next function's bytes.
        let disk = [0x90; 5];
        let diff = compare(&disk, &[0xb8, 0xc3, 0xc3, 0xc3, 0xc3]);
        let bounds = Boundaries { arch: X64, base: 0, section: 0..5, info: None };
        let mut pieces = Vec::new();
        bounds.split_run(0, &diff.runs[0], Some(0), &mut pieces, |_, _| vec![
            ResolvedSymbol {
                name: "leaf".into(), module_name: "fixture".into(), rva: 1, va: 1, is_function: true,
            },
        ]);
        let row = diff.previews(&pieces, X64, Some(&CapstoneDisassembler::new().unwrap()),
            |va, len| disk.get(va as usize..va as usize + len), &Default::default()).pop().unwrap();
        assert_eq!(row.original.finish().1, "nop; nop; nop; nop; nop");
        assert_eq!(row.current.finish(), (None, UNAVAILABLE.into()));
    }

    #[test]
    fn capped_scan_never_invents_the_rest_of_an_operand() {
        let disk = [0xc3, 0x11, 0x22, 0x33, 0x44];
        let mut diff = SectionDiff::default();
        assert!(diff.compare(0, &disk, &[0xb8, 0x11, 0x22, 0x33, 0xaa], &[], 1));
        let row = previews(&diff, &disk, X64, Some(0)).pop().unwrap();
        assert_eq!(row.original.finish().1, "ret");
        assert_eq!(row.current.finish(), (None, UNAVAILABLE.into()));
    }
}
