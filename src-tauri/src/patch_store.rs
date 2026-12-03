use crate::state::PatchInfo;

static STORE: crate::data_dir::TargetStore = crate::data_dir::TargetStore::new("patches.json");

pub fn load_patches(key: &str) -> Vec<PatchInfo> {
    let mut rows = STORE.load::<PatchInfo>(key);
    for row in &mut rows {
        row.id = uuid::Uuid::new_v4().to_string();
        row.address = 0;
        row.is_applied = false;
    }
    rows
}

pub fn save_patches(key: &str, patches: &[PatchInfo]) {
    STORE.save(key, patches);
}
