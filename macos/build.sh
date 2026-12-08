#!/bin/sh
# Build LinkUnzip for Mac: the Safari extension inside its app, with the Rust library linked in.
#   macos/build.sh            -> macos/build/Build/Products/Release/LinkUnzip.app
# Needs Xcode, Rust (cargo) and Python 3.
set -eu
cd "$(dirname "$0")/.."

# The extension target supports macOS 12 and later: build the library for the same.
export MACOSX_DEPLOYMENT_TARGET=12.0

python3 tools/make_safari.py
cargo build --release --locked --lib
xcodebuild -project macos/LinkUnzip/LinkUnzip.xcodeproj -scheme LinkUnzip -configuration Release \
  -derivedDataPath macos/build build "$@"
