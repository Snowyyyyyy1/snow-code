#!/bin/bash
# Compiles the real pin registry and forwarder for macOS and runs them against TLS origins
# that present the pinned key and an impostor key. Needs Xcode and Node on PATH.
set -euo pipefail
module_dir=$(cd "$(dirname "$0")/.." && pwd)
# apps/mobile ignores *.pem, so the tests share the desktop pin fixtures.
fixtures="$module_dir/../../../desktop/src/hostKeys/fixtures"
sdk=$(xcrun --sdk macosx --show-sdk-path)
compiler=$(xcrun --find swiftc)
output=$(mktemp -d)
origins=()
cleanup() {
  for pid in "${origins[@]}"; do kill "$pid" 2>/dev/null && wait "$pid" 2>/dev/null || true; done
  rm -rf "$output"
}
trap cleanup EXIT

start_origin() {
  node "$module_dir/tests/origin.mjs" "$fixtures/$1-cert.pem" "$fixtures/$1-key.pem" >"$output/$1.port" &
  origins+=("$!")
  for _ in $(seq 100); do
    [[ -s "$output/$1.port" ]] && return
    sleep 0.05
  done
  echo "origin $1 did not start" >&2
  exit 1
}
start_origin pinned-host
start_origin other-host

"$compiler" -O -target "$(uname -m)-apple-macos14" -sdk "$sdk" \
  -module-cache-path "$output/module-cache" \
  "$module_dir/ios/HostKeyPins.swift" "$module_dir/ios/T3PinnedForwarder.swift" \
  "$module_dir/tests/ios/main.swift" \
  -o "$output/host-key-tests"

PINNED_PORT=$(cat "$output/pinned-host.port") IMPOSTOR_PORT=$(cat "$output/other-host.port") \
  FIXTURES="$fixtures" "$output/host-key-tests"
