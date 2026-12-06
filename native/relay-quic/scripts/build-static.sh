#!/usr/bin/env bash
# Builds a statically linked snw-relay-quic for this Linux machine's CPU and prints its SHA-256.
# The relay installer downloads this binary instead of compiling Rust on a small VPS, so one recipe
# serves CI (which proves it builds) and the release job (which publishes it).
#
#   native/relay-quic/scripts/build-static.sh OUT_DIR
#
# Writes OUT_DIR/snw-relay-quic-linux-<x86_64|aarch64>. Needs rustup, or a musl-native rustc such
# as the one in rust:alpine, and on Debian or Ubuntu the musl-tools package.
set -euo pipefail

[ $# -eq 1 ] || { echo "usage: $0 OUT_DIR" >&2; exit 2; }
OUT_DIR=$1
CRATE_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)

case "$(uname -m)" in
  x86_64) ARCH=x86_64 ;;
  aarch64|arm64) ARCH=aarch64 ;;
  *) echo "error: unsupported CPU $(uname -m)" >&2; exit 1 ;;
esac
TARGET="$ARCH-unknown-linux-musl"

if [ "$(rustc -vV | sed -n 's/^host: //p')" != "$TARGET" ]; then
  # ring compiles C for the target. musl-gcc is the wrapper that musl-tools installs.
  command -v musl-gcc >/dev/null 2>&1 || { echo "error: install musl-tools (musl-gcc is missing)" >&2; exit 1; }
  rustup target add "$TARGET"
  UNDERSCORED=${TARGET//-/_}
  export "CC_$UNDERSCORED=musl-gcc"
  export "CARGO_TARGET_$(tr 'a-z-' 'A-Z_' <<<"$TARGET")_LINKER=musl-gcc"
fi

cargo build --locked --release --manifest-path "$CRATE_DIR/Cargo.toml" --target "$TARGET"
BUILT="${CARGO_TARGET_DIR:-$CRATE_DIR/target}/$TARGET/release/snw-relay-quic"

# A dynamic binary would not start on the minimal Alpine image the relay runs in, or on a VPS whose
# libc differs. Check what was built, not what was asked for.
if ! file "$BUILT" | grep -qE 'statically linked|static-pie linked'; then
  echo "error: $BUILT is not statically linked:" >&2
  file "$BUILT" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
cp "$BUILT" "$OUT_DIR/snw-relay-quic-linux-$ARCH"
chmod 755 "$OUT_DIR/snw-relay-quic-linux-$ARCH"
(cd "$OUT_DIR" && { sha256sum "snw-relay-quic-linux-$ARCH" 2>/dev/null || shasum -a 256 "snw-relay-quic-linux-$ARCH"; })
