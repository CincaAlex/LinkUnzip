//! The helper's protocol ([`crate::host`]) for a program that links LinkUnzip instead of starting
//! it: the Mac app that carries the Safari extension. Safari hands the app one message and takes
//! one answer, so [`request`] passes a message on and answers with the replies collected since
//! the last call; the extension asks again while a job runs.
//!
//! A request is `{"send": <helper message>}` or `{"poll": true}`; the answer is
//! `{"events": [<helper replies>], "busy": <a job is running>, "last": <number of the last event>}`.
//!
//! `{"fs": <file request>}` is answered by [`crate::appfs`] instead, and `{"folder": ...}` names
//! the folder that stands in for Downloads (the one the person chose in the app).
//!
//! Safari now and then drops a message or its answer. So a request may carry `"ack": <last>`:
//! events stay queued until they are acknowledged and come again in the next answer (without
//! `ack` an answer hands its events over for good). And a `send` may carry a `"key"`: a message
//! whose key was seen before is not passed on twice.

use std::collections::{HashSet, VecDeque};
use std::ffi::{CStr, CString, c_char};
use std::io::{self, Read, Write};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::host;

/// How long a `send` waits for its first reply, so quick answers come back in the same call.
const FIRST_REPLY: Duration = Duration::from_millis(150);
/// Replies kept for an extension that stopped asking.
const MAX_QUEUED: usize = 5000;
/// `send` keys remembered.
const MAX_SEEN: usize = 64;

#[derive(Default)]
struct Shared {
    /// Replies not acknowledged yet, each with its number (counted from 1).
    events: VecDeque<(u64, Value)>,
    last: u64,
    /// Keys of the latest `send` requests, to recognise one that is repeated.
    seen: VecDeque<String>,
    /// Ids of the `inspect` and `extract` jobs that have not had their last reply yet.
    open: HashSet<String>,
}

struct Bridge {
    input: Mutex<Sender<Vec<u8>>>,
    shared: Arc<Mutex<Shared>>,
}

/// The helper's stdin: frames handed over by [`request`].
struct Frames {
    rx: Receiver<Vec<u8>>,
    current: Vec<u8>,
    at: usize,
}

impl Read for Frames {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.at == self.current.len() {
            match self.rx.recv() {
                Ok(next) => (self.current, self.at) = (next, 0),
                Err(_) => return Ok(0),
            }
        }
        let n = buf.len().min(self.current.len() - self.at);
        buf[..n].copy_from_slice(&self.current[self.at..self.at + n]);
        self.at += n;
        Ok(n)
    }
}

/// The helper's stdout: every complete frame becomes an event.
struct Replies {
    pending: Vec<u8>,
    shared: Arc<Mutex<Shared>>,
}

impl Write for Replies {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.pending.extend_from_slice(buf);
        while self.pending.len() >= 4 {
            let n = u32::from_le_bytes(self.pending[..4].try_into().unwrap()) as usize;
            if self.pending.len() < 4 + n {
                break;
            }
            if let Ok(value) = serde_json::from_slice::<Value>(&self.pending[4..4 + n]) {
                let mut shared = self.shared.lock().unwrap_or_else(|p| p.into_inner());
                if is_last_reply(&value)
                    && let Some(id) = value.get("id").and_then(Value::as_str)
                {
                    shared.open.remove(id);
                }
                shared.last += 1;
                let numbered = (shared.last, value);
                shared.events.push_back(numbered);
                // Nobody is listening any more (the extension's page is gone): keep the tail.
                if shared.events.len() > MAX_QUEUED {
                    shared.events.pop_front();
                }
            }
            self.pending.drain(..4 + n);
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn is_last_reply(value: &Value) -> bool {
    matches!(
        value.get("type").and_then(Value::as_str),
        Some("inspected" | "done" | "cancelled" | "error")
    )
}

fn bridge() -> &'static Bridge {
    static BRIDGE: OnceLock<Bridge> = OnceLock::new();
    BRIDGE.get_or_init(|| {
        let (tx, rx) = channel();
        let shared: Arc<Mutex<Shared>> = Arc::default();
        let (frames, replies) = (
            Frames {
                rx,
                current: Vec::new(),
                at: 0,
            },
            Replies {
                pending: Vec::new(),
                shared: shared.clone(),
            },
        );
        std::thread::spawn(move || {
            let _ = host::serve(frames, Box::new(replies), None);
        });
        Bridge {
            input: Mutex::new(tx),
            shared,
        }
    })
}

/// Answer one request (see the module docs). Never fails: a request that cannot be understood
/// gets `{"error": ...}`.
pub fn request(request: &str) -> Value {
    let request: Value = match serde_json::from_str(request) {
        Ok(v) => v,
        Err(e) => return json!({"error": format!("could not understand the request: {e}")}),
    };
    // A file of the extension's own engine: nothing to do with the helper's jobs.
    if let Some(file) = request.get("fs") {
        return crate::appfs::handle(file);
    }
    // The folder that stands in for Downloads: `{"folder": {"set": <path or null>}}` changes it,
    // `{"folder": {}}` only asks. Both answer `{"ok": true, "path": <the folder>}`.
    if let Some(folder) = request.get("folder") {
        if let Some(set) = folder.get("set") {
            host::set_downloads_dir(set.as_str().map(std::path::PathBuf::from));
        }
        return json!({"ok": true, "path": crate::disk::display_path(&host::downloads_dir())});
    }
    let bridge = bridge();
    let sent = request.get("send");
    let ack = request.get("ack").and_then(Value::as_u64);
    let repeated = sent.is_some()
        && request
            .get("key")
            .and_then(Value::as_str)
            .is_some_and(|key| {
                let mut shared = bridge.shared.lock().unwrap_or_else(|p| p.into_inner());
                if shared.seen.iter().any(|k| k == key) {
                    return true;
                }
                shared.seen.push_back(key.to_string());
                if shared.seen.len() > MAX_SEEN {
                    shared.seen.pop_front();
                }
                false
            });
    if let Some(message) = sent
        && !repeated
    {
        let Ok(bytes) = serde_json::to_vec(message) else {
            return json!({"error": "could not pass the message on"});
        };
        if matches!(
            message.get("type").and_then(Value::as_str),
            Some("inspect" | "extract")
        ) && let Some(id) = message.get("id").and_then(Value::as_str)
        {
            let mut shared = bridge.shared.lock().unwrap_or_else(|p| p.into_inner());
            shared.open.insert(id.to_string());
        }
        let mut frame = (bytes.len() as u32).to_le_bytes().to_vec();
        frame.extend_from_slice(&bytes);
        let input = bridge.input.lock().unwrap_or_else(|p| p.into_inner());
        if input.send(frame).is_err() {
            return json!({"error": "the LinkUnzip helper stopped"});
        }
    }
    let deadline = Instant::now() + FIRST_REPLY;
    loop {
        {
            let mut shared = bridge.shared.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(ack) = ack {
                while shared.events.front().is_some_and(|(n, _)| *n <= ack) {
                    shared.events.pop_front();
                }
            }
            if sent.is_none() || !shared.events.is_empty() || Instant::now() >= deadline {
                let events: Vec<Value> = match ack {
                    Some(_) => shared.events.iter().map(|(_, e)| e.clone()).collect(),
                    None => shared.events.drain(..).map(|(_, e)| e).collect(),
                };
                let last = shared.events.back().map_or(shared.last, |(n, _)| *n);
                return json!({"events": events, "busy": !shared.open.is_empty(), "last": last});
            }
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// [`request`] for C callers: takes and returns NUL-terminated UTF-8 JSON. The answer must be
/// given back to [`linkunzip_free`].
///
/// # Safety
/// `json` must be null or point to a NUL-terminated string that stays valid during the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn linkunzip_request(json: *const c_char) -> *mut c_char {
    let answer = std::panic::catch_unwind(|| {
        if json.is_null() {
            return json!({"error": "no request"});
        }
        // SAFETY: the caller promises a valid NUL-terminated string.
        match unsafe { CStr::from_ptr(json) }.to_str() {
            Ok(text) => request(text),
            Err(_) => json!({"error": "the request is not UTF-8"}),
        }
    })
    .unwrap_or_else(|_| json!({"error": "the LinkUnzip helper failed"}));
    CString::new(answer.to_string()).map_or(std::ptr::null_mut(), CString::into_raw)
}

/// Free an answer of [`linkunzip_request`].
///
/// # Safety
/// `answer` must be null or a pointer returned by [`linkunzip_request`], not freed before.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn linkunzip_free(answer: *mut c_char) {
    if !answer.is_null() {
        // SAFETY: the caller promises it came from `CString::into_raw` above.
        drop(unsafe { CString::from_raw(answer) });
    }
}
