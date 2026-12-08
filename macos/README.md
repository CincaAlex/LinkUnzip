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

Tests: `cargo test --test ffi`, `node tools/safari_test.mjs`.

## Not done yet

- Not run inside Safari yet: everything up to Safari is tested, the extension in Safari is not.
- Password-protected zips, zips inside zips and links that need your login: the library can't
  (see `extension/route.js`), and in Safari the browser engine has nowhere to write.
- Choosing a folder: everything goes to `~/Downloads/<zip name>`.
- Preview (the eye in the file list): it relies on a service worker.
- Notifications when a job ends.
- The popup still says "Windows helper" where it means the Mac app.
- Apple silicon only: the library is built for the Mac it is built on.
