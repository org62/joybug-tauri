use super::*;
use header::parse_header;
use std::fs;
use HeaderImportOutcome::{Conflicts, Imported};

const FIXTURE: &str = r#"
#pragma once
#ifndef SAMPLE_H
#define SAMPLE_H
#include <stddef.h>
#include <stdint.h>
#if defined(__cplusplus)
extern "C" {
#elif defined(__STDC_VERSION__) && __STDC_VERSION__ >= 201112L
#define CHECK(test, reason) _Static_assert(test, reason)
#else
#define CHECK(test, reason)
#endif
#define UNUSED foobar(x)
#define WIDTH (0x10UL)
typedef enum { IDLE = -1, ACTIVE = 1u << 3, OTHER } Status;
struct PairTag;
typedef struct {
    uint8_t tag;
    Pair p;
    uint8_t grid[2][WIDTH];
    void (*cb)(void*);
} Record;
CHECK(sizeof(Record) == 48, "not ; } // a comment, or delimiter");
typedef struct PairTag { uint16_t left, right; } Pair;
typedef union { struct PairTag both; Status state; } Value;
_Static_assert(sizeof(Value) == 4, "union");
#endif
"#;

#[test]
fn header_layout_matches_saved_inspect_and_summary() {
    let defs = parse_header(FIXTURE).unwrap();
    let stored = serde_json::to_vec(&defs).unwrap();
    let defs: Vec<CustomTypeDef> = serde_json::from_slice(&stored).unwrap();
    let mut offline = |_: &str| None;
    let mut layouts = Layouts::new(&defs, false, &mut offline);
    let by_name = |name| defs.iter().find(|d| d.name == name).unwrap();
    let record = by_name("Record");
    assert_eq!(layouts.size(record).unwrap(), 48);
    let layout = layouts.layout(record).unwrap();
    assert_eq!(layout.size, 48);
    assert_eq!(
        layout.members.iter().map(|m| m.offset).collect::<Vec<_>>(),
        [0, 2, 6, 40]
    );
    assert!(record.fields.iter().all(|f| f.offset.is_none()));
    let grid = &layout.members[2].type_ref;
    assert!(grid.name.ends_with("[2][16]"));
    let TypeClassData::Array { element, count: 2 } = &grid.class else {
        panic!("grid rows")
    };
    assert!(matches!(
        element.class,
        TypeClassData::Array { count: 16, .. }
    ));
    let cb = &layout.members[3].type_ref;
    assert_eq!(cb.name, "void (*)(void*)");
    let TypeClassData::Pointer { pointee } = &cb.class else {
        panic!("callback address")
    };
    assert!(matches!(pointee.class, TypeClassData::Unknown));
    let status = layouts.layout(by_name("Status")).unwrap();
    assert_eq!(status.kind, "enum");
    assert_eq!(status.size, 4);
    assert_eq!(
        status
            .enum_values
            .iter()
            .map(|v| v.value)
            .collect::<Vec<_>>(),
        [-1, 8, 9]
    );
    let union = layouts.layout(by_name("Value")).unwrap();
    assert_eq!(union.members[0].type_ref.name, "Pair");
    assert_eq!(union.members[1].offset, 0);
    assert!(matches!(
        union.members[1].type_ref.class,
        TypeClassData::Enum { index: 0 }
    ));
}

#[test]
fn dependency_walk_is_bounded_and_only_visits_reachable_values() {
    let mut text =
        String::from("typedef struct Node { struct Node *next; Opaque **other; } Node;\n");
    for i in 0..127 {
        text.push_str(&format!("struct L{i} {{ L{} value; }};\n", i + 1));
    }
    text.push_str("struct L127 { long value; };\n_Static_assert(sizeof(L0)==4, \"long\");");
    let defs = parse_header(&text).unwrap();
    let mut offline = |_: &str| None;
    let mut layouts = Layouts::new(&defs, false, &mut offline);
    let node = layouts.layout(&defs[0]).unwrap();
    assert_eq!(node.size, 16);
    let TypeClassData::Pointer { pointee } = &node.members[1].type_ref.class else {
        panic!()
    };
    assert!(matches!(pointee.class, TypeClassData::Pointer { .. }));
    text.push_str("struct TooDeep { L0 child; };");
    assert!(parse_header(&text)
        .unwrap_err()
        .to_string()
        .contains("depth"));
    let legacy = r#"[{"name":"Old","id":"stored","size":40,"fields":[{"name":"a","offset":9,"type_expr":"_PDB"},{"name":"b","type_expr":"_PDB"}]},{"name":"Other","fields":[{"name":"c","type_expr":"Missing"}]}]"#;
    let defs: Vec<CustomTypeDef> = serde_json::from_str(legacy).unwrap();
    let mut calls = Vec::new();
    let resolved = Layouts::new(&defs, false, &mut |n| {
        calls.push(n.to_owned());
        Some(ResolvedNamed {
            type_ref: TypeRefData {
                name: n.into(),
                size: 4,
                class: TypeClassData::Udt { index: 7 },
            },
            module_base: Some("0x1000".into()),
        })
    })
    .layout(&defs[0])
    .unwrap();
    assert_eq!(calls, ["_PDB"]);
    assert_eq!(resolved.members[0].offset, 9);
    assert_eq!(resolved.members[1].offset, 16);
    assert_eq!(resolved.size, 40);
}

#[test]
fn bindings_survive_name_collisions_and_manual_offsets() {
    let mut defs = parse_header(
        r#"
        #define VERIFY(cond) _Static_assert(cond, "size");
        typedef struct Tag { uint64_t n; } Word;
        typedef uint16_t Tag;
        struct Row { uint8_t b; Tag s; struct Tag m; Word n; };
        VERIFY(sizeof(Row) == 24)
    "#,
    )
    .unwrap();
    defs.push(parse_c_struct("struct uint8_t { u64 other; };").unwrap());
    defs.push(parse_c_struct("struct Row { int x; };").unwrap());
    let mut manual = parse_c_struct("struct Manual { ns::Payload *x; int y, z; };").unwrap();
    manual.fields[0].offset = Some(32);
    manual.fields[1].offset = Some(0);
    defs.push(manual);
    let mut pdb = |name: &str| {
        assert_eq!(name, "ns::Payload");
        None
    };
    let mut layouts = Layouts::new(&defs, false, &mut pdb);
    assert_eq!(layouts.size(&defs[1]).unwrap(), 24);
    assert_eq!(layouts.size(&defs[3]).unwrap(), 4);
    let layout = layouts.layout(&defs[1]).unwrap();
    assert_eq!(
        layout
            .members
            .iter()
            .map(|f| f.type_ref.size)
            .collect::<Vec<_>>(),
        [1, 2, 8, 8]
    );
    let manual = layouts.layout(&defs[4]).unwrap();
    assert_eq!(manual.members[0].type_ref.size, 8);
    assert_eq!(manual.members[2].offset, 4);
    assert_eq!(manual.size, 40);
}

#[test]
fn oversized_nested_type_refs_are_rejected_before_expansion() {
    let fields = (0..1000)
        .map(|i| format!("f{i}"))
        .collect::<Vec<_>>()
        .join(",");
    let source = format!(
        "typedef int {} Ptrs; struct Many {{ Ptrs {fields}; }};",
        "*".repeat(128)
    );
    assert!(parse_header(&source)
        .unwrap_err()
        .to_string()
        .contains("expanded layout"));
}

#[test]
fn bad_input_never_commits_even_a_valid_prefix() {
    let dir = tempfile::tempdir().unwrap();
    let store = CustomStore::new(dir.path().into());
    let path = dir.path().join("broken.h");
    for tail in [
        "struct Bad { void (*cb)(1); };",
        "struct Bad { union Prefix tag; };",
        "_Static_assert(sizeof(Prefix) == 2 && 1, \"bad comparison\");",
        "#define uint8_t uint64_t\nstruct Late { uint8_t tag; };",
        "struct A { B b; }; struct B { A a; };",
        "struct Missing { Absent x; };",
        "struct A { int x[0]; };",
        "struct A { int x[1ULL << 32]; };",
        "struct A { int x[0x40000000]; };",
        "struct A { char a[0xffffffff]; int n; };",
        "struct A { int n; char a[0xfffffffb]; };",
        "#pragma pack(push, 1)",
        "#include <windows.h>",
        "_Static_assert(sizeof(Prefix) == 8, \"bad\");",
        "_Static_assert(1, \"unsupported\");",
        "struct Late { unsigned flags:3; };",
        "struct A { int a, a; };",
        "struct A { struct { int a; }; };",
        "struct Prefix { int n; };",
        "enum E : long { A };",
        "enum E { A = 1u << 31 };",
        "enum E { A = 2147483647, B };",
        "enum E { A = 2 / 0 };",
        "enum E { A = 1 << 66 };",
        "#define A B\n#define B A\nstruct Late { char x[A]; };",
        "typedef B A; typedef A B;",
        "struct Late { int x;",
        "#ifndef TEST",
        "/* unfinished",
    ] {
        fs::write(&path, format!("struct Prefix {{ int x; }};\n{tail}")).unwrap();
        let err = store.import(&path, None).expect_err(tail).to_string();
        assert!(err.contains("line ") && err.contains("column "), "{err}");
        assert!(!store.path.exists());
    }
    for text in [
        "".to_owned(),
        " ".repeat(header::MAX_BYTES + 1),
        format!("struct A {{ int {}x; }};", "*".repeat(129)),
        format!("enum E {{ A = {}1{} }};", "(".repeat(129), ")".repeat(129)),
    ] {
        fs::write(&path, text).unwrap();
        assert!(store.import(&path, None).is_err());
    }
    fs::write(&path, [0xff, 0xfe]).unwrap();
    assert!(store.import(&path, None).is_err());
    assert!(store.load().unwrap().is_empty());
}

#[test]
fn replacement_requires_the_same_input_and_records() {
    let dir = tempfile::tempdir().unwrap();
    let store = CustomStore::new(dir.path().into());
    let path = dir.path().join("types.h");
    fs::write(&path, FIXTURE).unwrap();
    assert!(matches!(
        store.import(&path, None).unwrap(),
        Imported {
            added: 4,
            replaced: 0
        }
    ));
    let saved = store.load().unwrap();
    let preview = |token| match store.import(&path, token).unwrap() {
        Conflicts {
            names,
            confirmation,
        } => {
            assert_eq!(names, ["Pair", "Record", "Status", "Value"]);
            confirmation
        }
        _ => panic!("unexpected commit"),
    };
    let before = fs::read(&store.path).unwrap();
    let first = preview(None);
    assert_eq!(fs::read(&store.path).unwrap(), before);
    fs::write(&path, format!("{FIXTURE}\nstruct New {{ int x; }};")).unwrap();
    let second = preview(Some(&first));
    let mut record = saved.iter().find(|d| d.name == "Record").unwrap().clone();
    record.comment = Some("edited".into());
    store.save(record).unwrap();
    let third = preview(Some(&second));
    store
        .save(parse_c_struct("struct record { int unrelated; };").unwrap())
        .unwrap();
    assert!(matches!(
        store.import(&path, Some(&third)).unwrap(),
        Imported {
            added: 1,
            replaced: 4
        }
    ));
    let reloaded = CustomStore::new(dir.path().into()).load().unwrap();
    assert_eq!(reloaded.len(), 6);
    for def in saved.iter() {
        let stored = reloaded.iter().find(|d| d.name == def.name).unwrap();
        assert_eq!(stored.id, def.id);
        assert!(stored.comment.is_none());
    }
    assert!(reloaded.iter().any(|d| d.name == "record"));
    store
        .save(parse_c_struct("struct Record { int duplicate; };").unwrap())
        .unwrap();
    assert!(store
        .import(&path, None)
        .unwrap_err()
        .to_string()
        .contains("Multiple saved"));
}

#[test]
fn unreadable_or_failed_store_never_publishes_candidates() {
    let dir = tempfile::tempdir().unwrap();
    let store = CustomStore::new(dir.path().into());
    let old = store.load().unwrap();
    // Force persist to fail after staging, on every OS, even as root.
    let result = store.update(|candidate| {
        candidate.push(parse_c_struct("struct New { int a; };").unwrap());
        fs::create_dir(&store.path).unwrap();
        Ok(((), true))
    });
    assert!(result.is_err());
    assert!(Arc::ptr_eq(&old, &store.load().unwrap()));
    fs::remove_dir(&store.path).unwrap();
    fs::write(&store.path, b"malformed").unwrap();
    assert!(store
        .save(parse_c_struct("struct Type { int n; };").unwrap())
        .is_err());
    assert!(store.delete("any").is_err());
    assert_eq!(fs::read(&store.path).unwrap(), b"malformed");
}
