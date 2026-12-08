#!/usr/bin/env python3
"""Write macos/Extension: the extension as Safari takes it.

The files are extension/ as they are; only the manifest differs. Safari has no offscreen pages,
downloads or notifications, runs the background as a page (background.html), and talks to the
Mac app that carries it instead of a native-messaging host.
"""

import json
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "extension"
OUT = ROOT / "macos" / "Extension"

DROP_KEYS = ["key", "minimum_chrome_version", "externally_connectable", "optional_permissions"]
DROP_PERMISSIONS = {"offscreen", "notifications", "downloads", "downloads.ui"}
# Only Chrome loads these.
DROP_FILES = ["offscreen.html", "offscreen.js", "README.md"]


def main():
    if OUT.exists():
        shutil.rmtree(OUT)
    shutil.copytree(SRC, OUT)
    for name in DROP_FILES:
        (OUT / name).unlink()
    manifest = json.loads((SRC / "manifest.json").read_text(encoding="utf-8"))
    for key in DROP_KEYS:
        manifest.pop(key, None)
    manifest["permissions"] = [p for p in manifest["permissions"] if p not in DROP_PERMISSIONS]
    manifest["background"] = {"page": "background.html"}
    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {OUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
