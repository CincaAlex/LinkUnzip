//! The files the Mac app writes for the extension's own engine (src/appfs.rs), through the same
//! door the app uses (src/ffi.rs).

use linkunzip::ffi::request;
use serde_json::{Value, json};

fn fs(file: Value) -> Value {
    request(&json!({"fs": file}).to_string())
}

#[test]
fn a_file_is_written_in_pieces_read_back_and_kept_inside_downloads() {
    let home = tempfile::tempdir().unwrap();
    let downloads = home.path().join("Downloads");
    std::fs::create_dir(&downloads).unwrap();
    // SAFETY: the only test in this program, so nothing else reads the environment meanwhile.
    unsafe {
        std::env::remove_var("USERPROFILE");
        std::env::set_var("HOME", home.path());
    }

    let place = fs(json!({"op": "where", "root": "zip"}));
    assert_eq!(
        place["path"],
        downloads.join("zip").to_str().unwrap(),
        "{place}"
    );

    // "hello " then "world": the name appears only with the last piece.
    let path = json!(["a", "b.txt"]);
    let first =
        fs(json!({"op": "write", "root": "zip", "path": path, "offset": 0, "data": "aGVsbG8g"}));
    assert_eq!(first["ok"], true, "{first}");
    assert_eq!(
        fs(json!({"op": "stat", "root": "zip", "path": path}))["size"],
        Value::Null
    );
    let last = json!({"op": "write", "root": "zip", "path": path, "offset": 6, "data": "d29ybGQ=", "last": true});
    assert_eq!(fs(last.clone())["ok"], true);
    let file = downloads.join("zip/a/b.txt");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "hello world");
    assert!(!downloads.join("zip/a/b.txt.part").exists());
    assert_eq!(
        fs(json!({"op": "stat", "root": "zip", "path": path}))["size"],
        11
    );

    let read = fs(json!({"op": "read", "root": "zip", "path": path, "offset": 6, "len": 100}));
    assert_eq!(read["data"], "d29ybGQ=", "{read}");
    assert_eq!(read["eof"], true);

    // An unfinished file is thrown away; a new first piece starts the file afresh.
    let other = json!(["c.bin"]);
    fs(json!({"op": "write", "root": "zip", "path": other, "offset": 0, "data": "aGVsbG8g"}));
    assert!(downloads.join("zip/c.bin.part").exists());
    assert_eq!(
        fs(json!({"op": "abort", "root": "zip", "path": other}))["ok"],
        true
    );
    assert!(!downloads.join("zip/c.bin.part").exists());
    fs(
        json!({"op": "write", "root": "zip", "path": path, "offset": 0, "data": "d29ybGQ=", "last": true}),
    );
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "world");

    assert_eq!(
        fs(json!({"op": "mkdir", "root": "zip", "path": ["empty", "deep"]}))["ok"],
        true
    );
    assert!(downloads.join("zip/empty/deep").is_dir());
    let listed = fs(json!({"op": "list", "root": "zip"}));
    let mut names: Vec<(String, bool)> = listed["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| {
            (
                e["name"].as_str().unwrap().to_string(),
                e["dir"].as_bool().unwrap(),
            )
        })
        .collect();
    names.sort();
    assert_eq!(
        names,
        [("a".to_string(), true), ("empty".to_string(), true)]
    );

    // Nothing reaches outside the folder.
    for bad in [json!(["..", "x"]), json!(["a/b"]), json!([""]), json!([])] {
        let refused = fs(
            json!({"op": "write", "root": "zip", "path": bad, "offset": 0, "data": "", "last": true}),
        );
        assert_eq!(refused["code"], "bad_request", "{refused}");
    }
    assert_eq!(
        fs(json!({"op": "mkdir", "root": "..", "path": ["x"]}))["code"],
        "bad_request"
    );
    assert!(!home.path().join("x").exists());
    assert_eq!(fs(json!({"op": "nope"}))["ok"], false);

    // A folder the person chose stands in for Downloads, until it is given up again.
    let chosen = home.path().join("Elsewhere");
    std::fs::create_dir(&chosen).unwrap();
    let set = request(&json!({"folder": {"set": chosen}}).to_string());
    assert_eq!(set["path"], chosen.to_str().unwrap(), "{set}");
    assert_eq!(
        request(r#"{"folder":{}}"#)["path"],
        chosen.to_str().unwrap()
    );
    fs(
        json!({"op": "write", "root": "zip", "path": ["c.txt"], "offset": 0, "data": "d29ybGQ=", "last": true}),
    );
    assert_eq!(
        std::fs::read_to_string(chosen.join("zip/c.txt")).unwrap(),
        "world"
    );
    let hello = request(r#"{"send":{"type":"hello"}}"#);
    assert_eq!(
        hello["events"][0]["downloads_dir"],
        chosen.to_str().unwrap(),
        "{hello}"
    );
    let back = request(r#"{"folder":{"set":null}}"#);
    assert_eq!(back["path"], downloads.to_str().unwrap(), "{back}");
}
