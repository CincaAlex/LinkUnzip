//! The linked-in helper (src/ffi.rs), as the Mac app uses it: send, then poll until done.

mod common;

use std::time::{Duration, Instant};

use common::server::{ServerOptions, TestServer};
use common::{assert_tree_matches, fixture};
use linkunzip::ffi::request;
use serde_json::{Value, json};

fn poll_until(mut events: Vec<Value>, last: &str) -> Vec<Value> {
    let deadline = Instant::now() + Duration::from_secs(30);
    while !events
        .iter()
        .any(|e| e["type"] == last || e["type"] == "error")
    {
        assert!(Instant::now() < deadline, "no {last} in {events:?}");
        std::thread::sleep(Duration::from_millis(20));
        let answer = request(r#"{"poll":true}"#);
        events.extend(answer["events"].as_array().unwrap().iter().cloned());
    }
    events
}

#[test]
fn hello_then_extract_through_the_bridge() {
    let hello = request(r#"{"send":{"type":"hello"}}"#);
    assert_eq!(hello["events"][0]["type"], "hello", "{hello}");
    assert_eq!(hello["busy"], false);

    let fx = fixture("small");
    let server = TestServer::start(&fx.dir, ServerOptions::default());
    let out = tempfile::tempdir().unwrap();
    let first = request(
        &json!({"send": {"type": "extract", "id": "j1", "url": server.url_for(&fx.zip_name), "output": out.path()}})
            .to_string(),
    );
    let events = poll_until(first["events"].as_array().unwrap().clone(), "done");
    let done = events.last().unwrap();
    assert_eq!(done["type"], "done", "{done}");
    assert_tree_matches(out.path(), &fx, |_| true, |_| true);
    assert_eq!(request(r#"{"poll":true}"#)["busy"], false);

    // Safari lost an answer: with `ack` the events come again until they are acknowledged, and
    // a `send` that is repeated (same key) is not passed on twice.
    let send = r#"{"send":{"type":"hello"},"key":"k1","ack":0}"#;
    let lost = request(send);
    let again = request(send);
    assert_eq!(lost["events"].as_array().unwrap().len(), 1, "{lost}");
    assert_eq!(again["events"], lost["events"], "{again}");
    assert_eq!(again["last"], lost["last"]);
    let acked = request(&json!({"poll": true, "ack": lost["last"]}).to_string());
    assert_eq!(acked["events"].as_array().unwrap().len(), 0, "{acked}");
    assert_eq!(acked["last"], lost["last"]);

    assert!(request("not json")["error"].is_string());
}
