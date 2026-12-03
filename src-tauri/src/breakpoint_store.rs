use crate::state::BreakpointInfo;

static STORE: crate::data_dir::TargetStore = crate::data_dir::TargetStore::new("breakpoints.json");

pub fn load_breakpoints(key: &str) -> Vec<BreakpointInfo> {
    let mut rows = STORE.load::<BreakpointInfo>(key);
    for row in &mut rows {
        row.id = uuid::Uuid::new_v4().to_string();
        row.address = 0;
        row.is_active = false;
        // An access trace's collected results are live-only. Re-arm explicitly.
        row.enabled &= row.bp_kind != "watchpoint";
        row.auto = false;
        row.single_shot = false;
        row.binding_error = None;
        row.trap_mapping = None;
    }
    rows
}

pub fn save_breakpoints(key: &str, breakpoints: &[BreakpointInfo]) {
    // Auto-planted rows (module entry / TLS callbacks) are regenerated from settings
    // on each run, and single-shot rows are session-only — never persist either.
    let persistable: Vec<_> = breakpoints.iter()
        .filter(|b| !b.auto && !b.single_shot)
        .cloned()
        .map(|mut bp| {
            bp.address = 0;
            bp.is_active = false;
            bp.binding_error = None;
            bp.trap_mapping = None;
            bp
        })
        .collect();

    STORE.save(key, &persistable);
}
