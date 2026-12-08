#!/bin/sh
# Build LinkUnzip for Mac: the Safari extension inside its app, with the Rust library linked in.
#   macos/build.sh            -> macos/build/Build/Products/Release/LinkUnzip.app
# Needs Xcode, Rust (cargo) and Python 3. With rustup and both Apple targets installed
# (rustup target add aarch64-apple-darwin x86_64-apple-darwin) the app runs on Apple silicon
# and Intel Macs; with another Rust it is built for this Mac's processor only.
set -eu
cd "$(dirname "$0")/.."

# The extension target supports macOS 12 and later: build the library for the same.
export MACOSX_DEPLOYMENT_TARGET=12.0

python3 tools/make_safari.py

# Homebrew keeps rustup out of the PATH next to its own Rust.
RUSTUP=$(command -v rustup || echo /opt/homebrew/opt/rustup/bin/rustup)
TARGETS="aarch64-apple-darwin x86_64-apple-darwin"
universal=yes
for target in $TARGETS; do
  "$RUSTUP" target list --installed 2>/dev/null | grep -qx "$target" || universal=no
done

if [ "$universal" = yes ]; then
  # That toolchain's own cargo and rustc, not another Rust that comes first in the PATH.
  toolchain=$("$RUSTUP" run stable rustc --print sysroot)
  for target in $TARGETS; do
    PATH="$toolchain/bin:$PATH" cargo build --release --locked --lib --target "$target"
  done
  mkdir -p target/release
  lipo -create -output target/release/liblinkunzip.a \
    target/aarch64-apple-darwin/release/liblinkunzip.a target/x86_64-apple-darwin/release/liblinkunzip.a
  set -- ARCHS="arm64 x86_64" ONLY_ACTIVE_ARCH=NO "$@"
else
  echo "macos/build.sh: no rustup with both Apple targets, building for this Mac's processor only" >&2
  cargo build --release --locked --lib
fi

xcodebuild -project macos/LinkUnzip/LinkUnzip.xcodeproj -scheme LinkUnzip -configuration Release \
  -derivedDataPath macos/build build "$@"
