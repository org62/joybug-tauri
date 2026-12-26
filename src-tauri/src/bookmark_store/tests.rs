use super::*;
use crate::state::SessionInit;
use crate::test_util::TempDir;
use serde_json::{json, Value};

const VALUE: &str = "cddd6a25-a355-4276-9050-22d4d721eeef";
const POINTER: &str = "cddd6a25-a355-4276-9050-22d4d721eeee";
const CODE: &str = "cddd6a25-a355-4276-9050-22d4d721eeed";
const EXPR: &str = "cddd6a25-a355-4276-9050-22d4d721eeec";

fn store(dir: &TempDir) -> BookmarkStore {
    BookmarkStore { path: dir.0.join("bookmarks.json"), access: Mutex::new(()) }
}

fn session(key: &str) -> SessionStateUI {
    SessionStateUI::new(SessionInit {
        id: uuid::Uuid::new_v4().to_string(), name: key.into(), server_url: String::new(),
        launch_command: key.into(), working_directory: None, environment: None,
        is_local_run: true, attach_pid: None, non_invasive: false, jit_event_handle: None,
        sandbox: None, etw: None, linux_guest: None,
    })
}

fn transfer(dir: &TempDir, rows: Value) -> Result<Vec<BookmarkInfo>> {
    let file = json!({"format":"joybug-bookmarks", "version":1, "bookmarks":rows});
    read_transfer(&dir.file("import.json", &serde_json::to_vec(&file).unwrap()))
}

fn watch(id: &str, source: &str) -> Value {
    json!({"id":id, "kind":"expression", "expression":source})
}

#[test]
fn old_ids_and_mixed_definitions_round_trip_without_freezes_or_numeric_loss() {
    let dir = TempDir::new("joybug-bookmarks");
    let store = store(&dir);
    let old = json!({"source":[
        {"id":VALUE, "kind":"value", "raw_address":"0xFFFFFFFFFFFFFFFA", "value_type":"U64",
         "locked":true, "locked_value":"123", "name":"score", "group":"stats", "comment":"keep"},
        {"id":POINTER, "kind":"pointer", "module_name":"sample", "module_offset":u64::MAX,
         "pointer_offsets":[0, 0x20000000000001_u64], "value_type":"F64", "base_symbol":"sample!root"},
        {"id":CODE, "kind":"code", "module_name":"sample", "module_offset":512, "asm_text":"ret"}
    ]});
    fs::write(&store.path, serde_json::to_vec(&old).unwrap()).unwrap();
    let mut source = session("source");
    source.bookmarks = store.load("source").unwrap();
    assert_eq!(source.bookmarks[0].id, VALUE);
    store.save_expression(&mut source, None, "  (Shape* sample!root)->name  ").unwrap();
    let output = dir.0.join("portable.json");
    let report = store.prepare_export("source", &output).unwrap().publish(&output, false).unwrap();
    assert_eq!(report.exported, 4);
    let data: Value = serde_json::from_slice(&fs::read(&output).unwrap()).unwrap();
    assert_eq!(data["format"], "joybug-bookmarks");
    assert_eq!(data["version"], 1);
    assert_eq!(data["bookmarks"][0], json!({"id":VALUE,"kind":"value","raw_address":"0xFFFFFFFFFFFFFFFA",
        "value_type":"U64", "name":"score", "group":"stats", "comment":"keep"}));
    assert_eq!(data["bookmarks"][1]["module_offset"], "0xFFFFFFFFFFFFFFFF");
    assert_eq!(data["bookmarks"][1]["pointer_offsets"], json!(["0x0", "0x20000000000001"]));
    let mut destination = session("target");
    let counts = store.import(&mut destination, read_transfer(&output).unwrap()).unwrap();
    assert_eq!((counts.imported, counts.skipped), (4, 0));
    let loaded = store.load("target").unwrap();
    assert_eq!(loaded[0].id, VALUE);
    assert!(!loaded[0].locked && loaded[0].locked_value.is_none());
    assert_eq!(loaded[1].module_offset, Some(u64::MAX));
    assert_eq!(loaded[1].pointer_offsets.as_deref(), Some([0, 0x20000000000001_u64].as_slice()));
    assert_eq!(loaded[1].base_symbol.as_deref(), Some("sample!root"));
    let display = serde_json::to_value(&destination.to_debug_session().bookmarks[1]).unwrap();
    assert_eq!(display["module_offset"], "0xFFFFFFFFFFFFFFFF");
    assert_eq!(display["pointer_offsets"], json!(["0x0", "0x20000000000001"]));
    assert_eq!(loaded[2].asm_text.as_deref(), Some("ret"));
    assert_eq!(loaded[3].expression.as_deref(), Some("(Shape* sample!root)->name"));
    assert!(store.load("source").unwrap()[0].locked);
}

#[test]
fn legacy_scalar_and_pointer_omissions_round_trip_as_portable_defaults() {
    let dir = TempDir::new("joybug-bookmarks");
    let store = store(&dir);
    let old = json!({"source":[
        {"id":VALUE, "kind":"value", "raw_address":"0x1234"},
        {"id":POINTER, "kind":"pointer", "raw_address":"0x5678"}
    ]});
    fs::write(&store.path, serde_json::to_vec(&old).unwrap()).unwrap();
    let output = dir.0.join("portable.json");
    store.prepare_export("source", &output).unwrap().publish(&output, false).unwrap();
    let mut target = session("game");
    store.import(&mut target, read_transfer(&output).unwrap()).unwrap();
    let rows = store.load("game").unwrap();
    assert_eq!(rows[0].value_type.as_deref(), Some("U32"));
    assert_eq!(rows[0].pointer_offsets, None);
    assert_eq!(rows[1].value_type.as_deref(), Some("U32"));
    assert_eq!(rows[1].pointer_offsets, Some(Vec::new()));
}

#[test]
fn merge_keeps_existing_lock_and_first_incoming_id_and_never_activates_incoming_locks() {
    let dir = TempDir::new("joybug-bookmarks");
    let store = store(&dir);
    let mut target = session("game");
    store.add(&mut target, BookmarkInfo {
        id: VALUE.into(), kind: "value".into(), raw_address: Some("0x1000".into()),
        name: Some("original".into()), value_type: Some("U32".into()),
        locked: true, locked_value: Some("4".into()), freeze_id: Some(42), ..Default::default()
    }).unwrap();
    let file = json!([
        watch(VALUE, "duplicate"), watch(EXPR, "  invalid(  "), watch(&EXPR.to_uppercase(), "second"),
        watch(CODE, "invalid("),
        {"kind":"value", "id":POINTER, "raw_address":"0x1000", "value_type":"U32",
         "locked":true,"locked_value":"5","freeze_id":44}
    ]);
    let add = store.import(&mut target, transfer(&dir, file.clone()).unwrap()).unwrap();
    assert_eq!((add.imported, add.skipped), (3, 2));
    let before = fs::read(&store.path).unwrap();
    let again = store.import(&mut target, transfer(&dir, file).unwrap()).unwrap();
    assert_eq!((again.imported, again.skipped), (0, 5));
    let empty = store.import(&mut target, transfer(&dir, json!([])).unwrap()).unwrap();
    assert_eq!((empty.imported, empty.skipped), (0, 0));
    assert_eq!(fs::read(&store.path).unwrap(), before);
    let rows = &target.bookmarks;
    assert_eq!(rows.iter().map(|b| b.id.as_str()).collect::<Vec<_>>(), [VALUE, EXPR, CODE, POINTER]);
    assert_eq!(rows[0].name.as_deref(), Some("original"));
    assert!(rows[0].locked && rows[0].freeze_id == Some(42));
    assert_eq!(rows[1].expression.as_deref(), Some("invalid("));
    assert_eq!(rows[1].expression, rows[2].expression);
    assert!(!rows[3].locked && rows[3].locked_value.is_none() && rows[3].freeze_id.is_none());
    assert!(store.load("game").unwrap()[0].freeze_id.is_none());
}

#[test]
fn editing_expression_keeps_identity_and_metadata_and_snapshot_is_unresolved() {
    let dir = TempDir::new("joybug-bookmarks");
    let store = store(&dir);
    let mut target = session("game");
    let data = json!([{"id":EXPR, "kind":"expression", "expression":"symbol", "group":"A", "name":"N", "comment":"C"},
        {"id":VALUE,"kind":"code","raw_address":"0x40"}]);
    store.import(&mut target, transfer(&dir, data).unwrap()).unwrap();
    let first = target.to_debug_session();
    for (id, source) in [(None, "  "), (Some(VALUE), "a"), (Some(POINTER), "b")] {
        assert!(store.save_expression(&mut target, id, source).is_err());
    }
    store.save_expression(&mut target, Some(EXPR), "  unknown!symbol+1 ").unwrap();
    let after = target.to_debug_session();
    assert!(after.bookmark_revision > first.bookmark_revision);
    let row = &after.bookmarks[0];
    assert_eq!(row.id, EXPR);
    assert_eq!(row.expression.as_deref(), Some("unknown!symbol+1"));
    assert_eq!((row.name.as_deref(), row.comment.as_deref(), row.group.as_deref()), (Some("N"), Some("C"), Some("A")));
    assert!(!row.is_resolved && row.resolved_address.is_empty() && row.current_value.is_none());
    assert!(row.raw_address.is_none() && row.value_type.is_none() && row.pointer_offsets.is_none());
    assert_eq!(store.load("game").unwrap()[0].expression, row.expression);
}

#[test]
fn invalid_final_row_or_corrupt_store_never_commits_a_prefix() {
    let dir = TempDir::new("joybug-bookmarks");
    let store = store(&dir);
    let mut target = session("game");
    store.save_expression(&mut target, None, "first").unwrap();
    let before = fs::read(&store.path).unwrap();
    let revision = target.bookmark_revision;
    for invalid in [
        watch("not-a-uuid", "x"), watch(EXPR, "  "), json!({"kind":"expression","id":EXPR}),
        json!({"id":EXPR,"kind":"unknown"}),
        json!({"id":EXPR,"kind":"expression","expression":"x","raw_address":"0x1"}),
        json!({"id":EXPR,"kind":"value","raw_address":"0x1","value_type":"U4"}),
        json!({"id":EXPR,"kind":"code","module_name":"x","module_offset":"0x0","raw_address":"0x1"}),
        json!({"id":EXPR,"kind":"code","module_name":"x"}),
        json!({"id":EXPR,"kind":"code","raw_address":"0x10000000000000000"}),
        json!({"id":EXPR,"kind":"code","raw_address":12}),
        json!({"id":EXPR,"kind":"pointer","raw_address":"0x1","pointer_offsets":["0x-1"],"value_type":"U64"}),
    ] {
        let result = transfer(&dir, json!([watch(VALUE,"valid"), invalid]))
            .and_then(|rows| store.import(&mut target, rows));
        assert!(result.unwrap_err().to_string().contains("row 2"));
    }
    for (format, version) in [("wrong", 1), ("joybug-bookmarks", 2)] {
        let input = json!({"format":format,"version":version,"bookmarks":[]});
        assert!(read_transfer(&dir.file("bad.json", &serde_json::to_vec(&input).unwrap())).is_err());
    }
    assert_eq!(fs::read(&store.path).unwrap(), before);
    fs::write(&store.path, b"{broken").unwrap();
    let incoming = transfer(&dir, json!([watch(VALUE, "valid")])).unwrap();
    assert!(store.import(&mut target, incoming).is_err());
    assert!(store.save_expression(&mut target, None, "second").is_err());
    assert_eq!(fs::read(&store.path).unwrap(), b"{broken");
    assert_eq!(target.bookmark_revision, revision);
    assert_eq!(target.bookmarks.len(), 1);
    assert_eq!(target.bookmarks[0].expression.as_deref(), Some("first"));
}

#[test]
fn stale_same_target_edits_and_removals_do_not_lose_other_sessions_additions() {
    let dir = TempDir::new("joybug-bookmarks");
    let store = store(&dir);
    let mut first = session("game");
    let mut second = session("game");
    let mut other = session("another");
    store.save_expression(&mut first, None, "stale").unwrap();
    let id = first.bookmarks[0].id.clone();
    store.save_expression(&mut other, None, "private").unwrap();
    store.import(&mut second, transfer(&dir, json!([watch(EXPR,"peer")])).unwrap()).unwrap();
    store.save_expression(&mut first, Some(&id), "changed").unwrap();
    assert_eq!(store.load("game").unwrap()[1].id, EXPR);
    store.remove(&mut first, std::slice::from_ref(&id)).unwrap();
    store.save_expression(&mut second, None, "extra").unwrap();
    let current = store.load("game").unwrap();
    assert_eq!(current.iter().map(|b| b.expression.as_deref().unwrap()).collect::<Vec<_>>(), ["peer", "extra"]);
    assert_eq!(store.load("another").unwrap()[0].expression.as_deref(), Some("private"));
}

#[test]
fn import_uses_persisted_ids_and_replaces_only_the_stale_session_snapshot() {
    let dir = TempDir::new("joybug-bookmarks");
    let store = store(&dir);
    let mut first = session("game");
    let mut second = session("game");
    let initial = json!([watch(EXPR, "old"), watch(CODE, "removed"), watch(POINTER, "before")]);
    store.import(&mut first, transfer(&dir, initial).unwrap()).unwrap();
    second.bookmarks = store.load("game").unwrap();
    store.remove(&mut first, &[EXPR.into(), CODE.into()]).unwrap();
    store.save_expression(&mut first, Some(POINTER), "peer edit").unwrap();

    let incoming = json!([watch(EXPR, "restored"), watch(POINTER, "skip"), watch(EXPR, "repeat")]);
    let counts = store.import(&mut second, transfer(&dir, incoming).unwrap()).unwrap();
    assert_eq!((counts.imported, counts.skipped), (1, 2));
    let persisted = store.load("game").unwrap();
    for rows in [&second.bookmarks, &persisted] {
        let defs = rows.iter().map(|b| (b.id.as_str(), b.expression.as_deref().unwrap())).collect::<Vec<_>>();
        assert_eq!(defs, [(POINTER, "peer edit"), (EXPR, "restored")]);
    }
}

fn locked_session(store: &BookmarkStore) -> SessionStateUI {
    let mut owner = session("game");
    let value = BookmarkInfo {
        id: VALUE.into(), kind: "value".into(), raw_address: Some("0x1234".into()),
        value_type: Some("U32".into()), ..Default::default()
    };
    store.add(&mut owner, value.clone()).unwrap();
    store.attach_freeze(&mut owner, &value, 17, Some("3".into())).unwrap();
    owner
}

#[test]
fn peer_deletion_requires_releasing_the_local_freeze_before_reimport() {
    let dir = TempDir::new("joybug-bookmarks");
    let store = store(&dir);
    let mut owner = locked_session(&store);
    let mut peer = session("game");
    peer.bookmarks = store.load("game").unwrap();
    assert!(store.remove(&mut peer, &[VALUE.into()]).unwrap().is_empty());
    let after_delete = fs::read(&store.path).unwrap();
    let incoming = json!([watch(EXPR, "new"), {"id":VALUE, "kind":"value", "raw_address":"0x1234", "value_type":"U32"}]);
    let err = store.import(&mut owner, transfer(&dir, incoming.clone()).unwrap()).unwrap_err();
    assert!(err.to_string().contains("Unlock"));
    assert_eq!(owner.bookmarks[0].freeze_id, Some(17));
    assert_eq!(fs::read(&store.path).unwrap(), after_delete);

    // The caller can stop the local freeze even though no disk row remains.
    assert_eq!(store.unlock(&mut owner, VALUE).unwrap(), Some(17));
    assert!(owner.bookmarks.is_empty());
    assert_eq!(fs::read(&store.path).unwrap(), after_delete);
    let counts = store.import(&mut owner, transfer(&dir, incoming).unwrap()).unwrap();
    assert_eq!((counts.imported, counts.skipped), (2, 0));
    assert!(!owner.bookmarks[1].locked && owner.bookmarks[1].freeze_id.is_none());
    assert!(!store.load("game").unwrap()[1].locked);
}

#[test]
fn reused_uuid_cannot_redirect_a_live_or_in_flight_freeze_to_another_cell() {
    let dir = TempDir::new("joybug-bookmarks");
    let store = store(&dir);
    let mut owner = locked_session(&store);
    let mut peer = session("game");
    peer.bookmarks = store.load("game").unwrap();
    let pending = peer.bookmarks[0].clone();
    store.remove(&mut peer, &[VALUE.into()]).unwrap();
    let replacement = json!([{"id":VALUE, "kind":"value", "raw_address":"0x5678", "value_type":"U32"}]);
    store.import(&mut peer, transfer(&dir, replacement.clone()).unwrap()).unwrap();
    let new_cell = peer.bookmarks[0].clone();
    store.attach_freeze(&mut peer, &new_cell, 18, Some("3".into())).unwrap();
    let saved = fs::read(&store.path).unwrap();

    assert!(store.import(&mut owner, transfer(&dir, replacement).unwrap()).is_err());
    assert_eq!(store.unlock(&mut owner, VALUE).unwrap(), Some(17));
    assert_eq!(owner.bookmarks[0].raw_address.as_deref(), Some("0x5678"));
    assert!(store.attach_freeze(&mut owner, &pending, 19, None).is_err());
    assert!(owner.bookmarks[0].freeze_id.is_none());
    assert_eq!(peer.bookmarks[0].freeze_id, Some(18));
    assert_eq!(fs::read(&store.path).unwrap(), saved);
}

#[test]
fn skipped_row_retains_only_its_own_live_lock_after_peer_edits() {
    let dir = TempDir::new("joybug-bookmarks");
    let store = store(&dir);
    let mut owner = locked_session(&store);
    let mut peer = session("game");
    peer.bookmarks = store.load("game").unwrap();
    assert_eq!(store.unlock(&mut peer, VALUE).unwrap(), None);
    store.edit(&mut peer, VALUE, |row| row.name = Some("peer edit".into())).unwrap();
    let incoming = json!([watch(VALUE, "skip"), watch(EXPR, "new")]);
    store.import(&mut owner, transfer(&dir, incoming).unwrap()).unwrap();
    let live = &owner.bookmarks[0];
    assert_eq!(live.name.as_deref(), Some("peer edit"));
    assert!(live.locked && live.freeze_id == Some(17));
    assert_eq!(live.locked_value.as_deref(), Some("3"));
    let saved = store.load("game").unwrap();
    assert!(!saved[0].locked && saved[0].locked_value.is_none());
}

#[test]
fn export_requires_confirmation_and_preserves_internal_or_unreplaceable_output() {
    let dir = TempDir::new("joybug-bookmarks");
    let store = store(&dir);
    assert!(store.prepare_export("game", &store.path).is_err());
    let mut target = session("game");
    store.save_expression(&mut target, None, "first").unwrap();
    let saved = fs::read(&store.path).unwrap();
    assert!(store.prepare_export("game", &dir.0.join("./bookmarks.json")).is_err());
    let path = dir.file("export.json", b"original");
    let staged = store.prepare_export("game", &path).unwrap();
    assert!(staged.publish(&path, false).is_err());
    assert_eq!(fs::read(&path).unwrap(), b"original");
    store.prepare_export("game", &path).unwrap().publish(&path, true).unwrap();
    assert_eq!(read_transfer(&path).unwrap()[0].expression.as_deref(), Some("first"));
    let folder = dir.0.join("directory");
    fs::create_dir(&folder).unwrap();
    let sentinel = dir.file("directory/keep", b"original");
    assert!(store.prepare_export("game", &folder).unwrap().publish(&folder, true).is_err());
    assert_eq!(fs::read(sentinel).unwrap(), b"original");
    assert_eq!(fs::read(&store.path).unwrap(), saved);
}
