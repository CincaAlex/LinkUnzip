//! Files for the extension's own engine, when LinkUnzip is linked into the Mac app
//! ([`crate::ffi`]). Safari gives an extension no folder to write into, so what the browser
//! engine extracts itself (password-protected zips, zips inside zips, links that need the
//! browser's login) is written here, into a folder of Downloads.
//!
//! A request is `{"op": ..., "root": <folder in Downloads, or "">, "path": [<names>], ...}`:
//!
//! * `mkdir`: create the folder `path`.
//! * `write {offset, data, last}`: `data` (base64) at `offset` of `<path>.part`; `last` gives the
//!   file its name. Writing the same piece twice is harmless, so a lost answer can be repeated.
//! * `abort`: throw `<path>.part` away.
//! * `stat`: `{size}` of the file `path`, or `null`.
//! * `read {offset, len}`: `{data, eof}`.
//! * `list`: `{entries: [{name, dir}]}` of the root itself (the first [`MAX_LISTED`]).
//! * `where`: `{path}`, the root as the user knows it.
//!
//! The answer is `{"ok": true, ...}` or `{"ok": false, "code", "detail"}` with the helper's
//! error codes (`disk_full`, `folder_not_writable`, `bad_request`). Every name is one plain path
//! component: nothing here reaches outside Downloads.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::{disk, host};

const MAX_LISTED: usize = 50;
/// The most one `read` returns (the caller asks again from where it ended).
const MAX_READ: u64 = 4 << 20;

struct Refused {
    code: &'static str,
    detail: String,
}

fn bad(detail: impl Into<String>) -> Refused {
    Refused {
        code: "bad_request",
        detail: detail.into(),
    }
}

impl From<io::Error> for Refused {
    fn from(e: io::Error) -> Self {
        let code = match e.kind() {
            io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => "disk_full",
            _ => "folder_not_writable",
        };
        Refused {
            code,
            detail: e.to_string(),
        }
    }
}

/// One plain name: no way up, no way down (on Windows `\` separates too and `:` names a drive).
fn component(name: &str) -> Result<&str, Refused> {
    if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\', ':', '\0']) {
        return Err(bad(format!("not a file or folder name: {name:?}")));
    }
    Ok(name)
}

fn root(request: &Value) -> Result<PathBuf, Refused> {
    let mut dir = host::downloads_dir();
    match request.get("root").and_then(Value::as_str) {
        None | Some("") => {}
        Some(name) => dir.push(component(name)?),
    }
    Ok(dir)
}

fn target(request: &Value) -> Result<PathBuf, Refused> {
    let mut path = root(request)?;
    let parts = request
        .get("path")
        .and_then(Value::as_array)
        .filter(|parts| !parts.is_empty())
        .ok_or_else(|| bad("no path"))?;
    for part in parts {
        path.push(component(
            part.as_str().ok_or_else(|| bad("a name must be text"))?,
        )?);
    }
    Ok(path)
}

fn part_of(path: &Path) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".part");
    path.with_file_name(name)
}

fn number(request: &Value, key: &str) -> Result<u64, Refused> {
    request
        .get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| bad(format!("no {key}")))
}

fn answer(request: &Value) -> Result<Value, Refused> {
    match request.get("op").and_then(Value::as_str) {
        Some("mkdir") => {
            fs::create_dir_all(target(request)?)?;
            Ok(json!({}))
        }
        Some("write") => {
            let path = target(request)?;
            let part = part_of(&path);
            let offset = number(request, "offset")?;
            let data = request.get("data").and_then(Value::as_str).unwrap_or("");
            let data = from_base64(data).ok_or_else(|| bad("data is not base64"))?;
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            let mut file = OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(offset == 0)
                .open(&part)?;
            file.seek(SeekFrom::Start(offset))?;
            file.write_all(&data)?;
            if request.get("last").and_then(Value::as_bool) == Some(true) {
                file.set_len(offset + data.len() as u64)?;
                drop(file);
                fs::rename(&part, &path)?;
            }
            Ok(json!({}))
        }
        Some("abort") => {
            let _ = fs::remove_file(part_of(&target(request)?));
            Ok(json!({}))
        }
        Some("stat") => {
            let size = fs::metadata(target(request)?)
                .ok()
                .filter(|m| m.is_file())
                .map(|m| m.len());
            Ok(json!({"size": size}))
        }
        Some("read") => {
            let mut file = File::open(target(request)?)?;
            let offset = number(request, "offset")?;
            let len = number(request, "len")?.min(MAX_READ);
            file.seek(SeekFrom::Start(offset))?;
            let mut data = Vec::new();
            file.take(len).read_to_end(&mut data)?;
            let eof = (data.len() as u64) < len;
            Ok(json!({"data": to_base64(&data), "eof": eof}))
        }
        Some("list") => {
            let mut entries = Vec::new();
            if let Ok(dir) = fs::read_dir(root(request)?) {
                for entry in dir.flatten().take(MAX_LISTED) {
                    let is_dir = entry.file_type().is_ok_and(|t| t.is_dir());
                    entries
                        .push(json!({"name": entry.file_name().to_string_lossy(), "dir": is_dir}));
                }
            }
            Ok(json!({"entries": entries}))
        }
        Some("where") => Ok(json!({"path": disk::display_path(&root(request)?)})),
        other => Err(bad(format!("unknown op: {other:?}"))),
    }
}

/// Answer one file request (see the module docs). Never fails.
pub fn handle(request: &Value) -> Value {
    match answer(request) {
        Ok(mut fields) => {
            fields["ok"] = json!(true);
            fields
        }
        Err(refused) => json!({"ok": false, "code": refused.code, "detail": refused.detail}),
    }
}

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn to_base64(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let n = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(ALPHABET[(n >> (18 - 6 * i)) as usize & 63] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

fn from_base64(text: &str) -> Option<Vec<u8>> {
    let text = text.trim_end_matches('=').as_bytes();
    let mut out = Vec::with_capacity(text.len() / 4 * 3 + 3);
    let (mut bits, mut have) = (0u32, 0u32);
    for &c in text {
        let value = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        bits = (bits << 6) | u32::from(value);
        have += 6;
        if have >= 8 {
            have -= 8;
            out.push((bits >> have) as u8);
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_round_trip() {
        for len in 0..70usize {
            let data: Vec<u8> = (0..len).map(|i| (i * 37 + len) as u8).collect();
            let text = to_base64(&data);
            assert_eq!(text.len() % 4, 0);
            assert_eq!(from_base64(&text).unwrap(), data);
        }
        assert_eq!(to_base64(b"hello"), "aGVsbG8=");
        assert!(from_base64("a b").is_none());
    }

    #[test]
    fn names_stay_inside() {
        for name in ["", ".", "..", "a/b", "a\\b", "C:", "a\0b"] {
            assert!(component(name).is_err(), "{name:?}");
        }
        assert!(component("..a").is_ok());
        let up = json!({"op": "stat", "root": "x", "path": ["..", "y"]});
        assert_eq!(handle(&up)["code"], "bad_request");
        let root_up = json!({"op": "list", "root": "../x"});
        assert_eq!(handle(&root_up)["code"], "bad_request");
    }
}
