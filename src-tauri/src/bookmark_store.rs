use crate::state::BookmarkInfo;

static STORE: crate::data_dir::TargetStore = crate::data_dir::TargetStore::new("bookmarks.json");

pub fn load_bookmarks(key: &str) -> Vec<BookmarkInfo> {
    let mut rows = STORE.load::<BookmarkInfo>(key);
    for row in &mut rows {
        row.id = uuid::Uuid::new_v4().to_string();
        row.freeze_id = None;
    }
    rows
}

pub fn save_bookmarks(key: &str, bookmarks: &[BookmarkInfo]) {
    STORE.save(key, bookmarks);
}
