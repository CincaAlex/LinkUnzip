# LinkUnzip for Mac (Safari) - prototype

The Safari extension inside a Mac app. The extension is `extension/` as it is, with a Safari
manifest; the files are written by the Rust library (`src/`), linked into the app's extension.

```
 popup, right-click menu --> background.html --> engine/ in the same page: index, file list, cost
                                   |
                                   +--(browser.runtime.sendNativeMessage, asked again while a job runs)
                                   v
                    SafariWebExtensionHandler.swift --> liblinkunzip.a (src/ffi.rs, src/host.rs)
                                                        downloads, extracts, checks, writes ~/Downloads/<zip name>
```

## Build and run

```
macos/build.sh
# Safari did not list the extension when the app ran from a folder under ~/Library,
# so run it from ~/Applications.
ditto macos/build/Build/Products/Release/LinkUnzip.app ~/Applications/LinkUnzip.app
open ~/Applications/LinkUnzip.app
```

Needs Xcode, Rust and Python 3. The build is signed to run locally, so Safari only loads it
with **Settings > Developer > Allow unsigned extensions** turned on (it resets when Safari
quits). To sign with your team instead: `macos/build.sh DEVELOPMENT_TEAM=<team id>`. Then turn
LinkUnzip on in **Safari > Settings > Extensions**.

## What is where

| File | What |
|---|---|
| `extension/platform.js` | says whether this is Safari, and stands in for the APIs Safari lacks |
| `extension/safari.js` | the engine inside the background page, and the port to the Mac app |
| `tools/make_safari.py` | writes `macos/Extension` (the extension with Safari's manifest) |
| `src/ffi.rs` | the helper's protocol as two C functions |
| `macos/LinkUnzip/LinkUnzip Extension/SafariWebExtensionHandler.swift` | passes Safari's messages to the library |

Tests: `cargo test --test ffi --test appfs`, `node tools/safari_test.mjs`.

## What works in Safari

Checked by hand in Safari 27 on Apple silicon:

- Plain zips: the library downloads and writes them (`src/host.rs` through `src/ffi.rs`).
- Password-protected zips (ZipCrypto and AES) and zips inside zips: the browser engine extracts
  them and the app writes the files (`src/appfs.rs`, `appSink` in `extension/safari.js`).
- Notifications when a job ends; a click opens the folder. The app shows them, started hidden
  by the extension with a `linkunzip-mac://notify` link (`AppDelegate.swift`).
- Settings > Save extracted files to > A folder I choose: another folder than Downloads,
  picked in the Mac's own panel. The extension keeps a security-scoped bookmark to it (`Folder`
  in `SafariWebExtensionHandler.swift`). Not tried across a restart of Safari.
- Preview (the eye in the file list). Video, audio and PDFs are read whole into memory there
  (`extension/viewer.js`): Safari's background page can't stream them the way Chrome's worker
  does. Each preview opens in a fresh tab.

The app is universal (Apple silicon and Intel) when `macos/build.sh` finds rustup with both
Apple targets. The Intel half is built and linked, but has never been run.

## Not done yet

- Links that need your login go the same way as password zips, but were never tried.
- Very long extractions by the browser engine: Safari may unload the background page.
