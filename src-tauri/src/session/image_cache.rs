//! Session-state cache of original on-disk module images (built by
//! `joybug_core::pe_image`), used to detect in-memory code that differs from the
//! file it was loaded from (patches, hooks, self-modifying code).

use std::sync::{Arc, Mutex};

pub use joybug_core::pe_image::OriginalModuleImage;

use crate::state::SessionStateUI;
use crate::guest_files::Mapping;
use tauri::Emitter;

fn image_status(app: Option<&tauri::AppHandle>, session: &str, mapping: &Mapping, size: u64, error: Option<&str>) {
    if let Some(app) = app {
        let _ = app.emit("guest-image-status", serde_json::json!({
            "session_id":session,"base":format!("{:#x}",mapping.base),"size":size,"scope":mapping.scope(),"error":error
        }));
    }
}

pub(crate) fn build_guest_image(state: &Arc<Mutex<SessionStateUI>>, mapping: &Mapping) -> Result<Arc<OriginalModuleImage>, String> {
    {
        let s = state.lock().unwrap();
        if !mapping.current(&s) { return Err("Guest module mapping retired".into()); }
        if let Some(image) = s.original_images.get(&mapping.base) { return Ok(image.clone()); }
    }
    let file = mapping.module(state)?;
    // The resolver never modifies a published copy. Every refresh creates a
    // new generated path; the image holds this copy through its last reader.
    let image = unsafe { OriginalModuleImage::map_immutable_elf(file.path(), mapping.base, file.clone()) }
        .map_err(|e| format!("Cannot map {}: {e}", mapping.name))?;
    if image.unavailable { return Err(format!("Cannot parse guest image {}", mapping.name)); }
    let mut s = state.lock().unwrap();
    if !mapping.current(&s) { return Err("Guest module unloaded while building image".into()); }
    Ok(s.original_images.entry(mapping.base).or_insert_with(|| Arc::new(image)).clone())
}

/// The disk build is either the job itself or inline preparation for a larger
/// job (decompile / whole-image scan). Both pin the run owning its inputs.
#[derive(Clone, Copy)]
pub(crate) enum ImageWork {
    Independent(u64),
    Included(u64),
}

impl ImageWork {
    fn current(self, state: &SessionStateUI) -> bool {
        let (Self::Independent(run) | Self::Included(run)) = self;
        run == state.activity.id()
    }

    fn begin(self, state: &SessionStateUI) -> Option<crate::activity::ActivityGuard> {
        matches!(self, Self::Independent(_)).then(|| state.activity.begin(crate::activity::ActivityKind::ModuleImage))
    }
}

/// Ensure the module containing `address` has an image entry (building it
/// off-lock on first touch) and return a snapshot of all cached entries for
/// comparison. Building lazily per-touched-module keeps the first disassembly
/// after a pause from reading every loaded DLL off disk at once — a function's
/// instructions live in one module, so its covering image is all a given
/// disassembly response needs.
///
/// Runs for both x64 and ARM64: `OriginalModuleImage::build` is PE-arch-neutral
/// (pelite `pe64` parses both, DIR64 relocs apply to both), and ARM64
/// disassembly of the original bytes is now safe.
/// The build I/O happens without the state lock held; a short re-lock commits
/// the result, guarding against a racing insert from a concurrent path.
pub(crate) fn ensure_and_snapshot_images(
    state_arc: &Arc<Mutex<SessionStateUI>>,
    address: u64,
    app: Option<&tauri::AppHandle>,
    work: ImageWork,
) -> Vec<Arc<OriginalModuleImage>> {
    let (base, name, _activity) = {
        let s = state_arc.lock().unwrap();
        if !work.current(&s) { return Vec::new(); }
        if s.linux_guest.is_some() {
            if let Some(module) = s.modules.iter().find(|m| m.contains(address)) {
                if !s.original_images.contains_key(&module.base) {
                    if let Ok(Some(mapping)) = Mapping::for_base(&s, module.base) {
                        let size = module.size.unwrap_or(0) as u64;
                        match mapping.begin_image() {
                            Ok(true) => {
                                let state = state_arc.clone();
                                let run = s.activity.clone();
                                let handle = app.cloned();
                                std::thread::spawn(move || {
                                    let _activity = run.begin(crate::activity::ActivityKind::ModuleImage);
                                    let error = build_guest_image(&state, &mapping).err();
                                    let s = state.lock().unwrap();
                                    if mapping.current(&s) {
                                        mapping.finish_image(error.as_deref());
                                        image_status(handle.as_ref(), &s.id, &mapping, size, error.as_deref());
                                    }
                                });
                            }
                            Ok(false) => {}
                            Err(error) => image_status(app, &s.id, &mapping, size, Some(&error)),
                        }
                    }
                }
            }
            return s.original_images.values().cloned().collect();
        }
        let Some(module) = s.modules
            .iter()
            .find(|m| {
                let size = m.size.unwrap_or(0);
                address >= m.base
                    && (size == 0 || address < m.base + size)
                    && !s.original_images.contains_key(&m.base)
            }) else { return s.original_images.values().cloned().collect() };
        (module.base, module.name.clone(), work.begin(&s))
    };

    // Build off-lock (disk I/O + PE parse), then commit + snapshot under one lock.
    let image = Arc::new(OriginalModuleImage::build(&name, base));

    let mut state = state_arc.lock().unwrap();
    if !work.current(&state) || state.linux_guest.is_some() { return Vec::new(); }
    state.original_images.entry(base).or_insert(image);
    state.original_images.values().cloned().collect()
}

/// Ensure every `(base, name)` in `modules` has an image entry and return one
/// snapshot of all cached entries — the explicit-module-list variant of
/// [`ensure_and_snapshot_images`] (which builds only the module covering a
/// single address). One lock pass collects the missing modules, the builds run
/// off-lock, and one re-lock commits everything and takes the snapshot.
///
/// The list is passed in rather than read off `state.modules` because a
/// non-invasive `Open` session has no debug events to populate that cache — its
/// callers enumerate over the connection instead (`modules_or_enumerate`).
pub(crate) fn ensure_all_and_snapshot_images(
    state_arc: &Arc<Mutex<SessionStateUI>>,
    modules: &[(u64, String)],
    work: ImageWork,
) -> Result<Vec<Arc<OriginalModuleImage>>, String> {
    let state = state_arc.lock().unwrap();
    if !work.current(&state) { return Err("Target changed during image comparison".into()); }
    if state.linux_guest.is_some() {
        // Capture every token in one snapshot before waiting for any transfer.
        let mut mappings = Vec::with_capacity(modules.len());
        for (base, name) in modules {
            if name == "[vdso]" || name == "linux-vdso.so.1" { continue; }
            let mapping = Mapping::for_base(&state, *base)?.ok_or("Guest run ended")?;
            if mapping.name != *name { return Err("Guest mapping replaced during scan".into()); }
            mappings.push(mapping);
        }
        let _activity = if matches!(work, ImageWork::Independent(_))
            && mappings.iter().any(|m| !state.original_images.contains_key(&m.base)) {
            work.begin(&state)
        } else { None };
        drop(state);
        return mappings.iter().map(|m| build_guest_image(state_arc, m)).collect();
    }
    let missing: Vec<(u64, String)> = {
        modules
            .iter()
            .filter(|(base, _)| !state.original_images.contains_key(base))
            .cloned()
            .collect()
    };
    if missing.is_empty() { return Ok(state.original_images.values().cloned().collect()); }
    let _activity = work.begin(&state);
    drop(state);

    let built: Vec<_> = missing
        .into_iter()
        .map(|(base, name)| (base, Arc::new(OriginalModuleImage::build(&name, base))))
        .collect();

    let mut state = state_arc.lock().unwrap();
    if !work.current(&state) || state.linux_guest.is_some() { return Err("Target changed during image comparison".into()); }
    for (base, image) in built {
        state.original_images.entry(base).or_insert(image);
    }
    Ok(state.original_images.values().cloned().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::activity::{ActivityKind, ActivityRun};
    use crate::state::SessionInit;

    #[test]
    fn included_image_work_never_counts_or_populates_a_replacement_run() {
        let mut state = SessionStateUI::new(SessionInit {
            id: "images".into(), name: String::new(), server_url: String::new(),
            launch_command: String::new(), working_directory: None, environment: None,
            is_local_run: true, attach_pid: None, non_invasive: false, jit_event_handle: None,
            sandbox: None, linux_guest: None, etw: None,
        });
        let old = state.activity.clone();
        let nested = ImageWork::Included(old.id());
        assert!(nested.begin(&state).is_none());
        let draining = ImageWork::Independent(old.id()).begin(&state).unwrap();
        state.activity = ActivityRun::new("images", None);
        let state = Arc::new(Mutex::new(state));
        assert!(ensure_all_and_snapshot_images(&state, &[(0x1000, "unavailable".into())], nested).is_err());
        let replacement = state.lock().unwrap();
        assert!(replacement.original_images.is_empty());
        assert_eq!(replacement.activity.count(ActivityKind::ModuleImage), 0);
        assert_eq!(old.count(ActivityKind::ModuleImage), 1);
        drop(draining);
        assert_eq!(old.count(ActivityKind::ModuleImage), 0);
    }
}
