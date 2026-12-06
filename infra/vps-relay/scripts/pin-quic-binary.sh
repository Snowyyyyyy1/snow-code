#!/usr/bin/env bash
# Pins the prebuilt QUIC sidecar of a published release into quic-binary.pins, so that
# install.sh --quic downloads exactly those bytes.
#
#   infra/vps-relay/scripts/pin-quic-binary.sh TAG [SHA256SUMS_FILE]
#
# Without a file it reads the release's SHA256SUMS with `gh`. Run it after the release is
# published, check the diff, and commit quic-binary.pins.
set -euo pipefail

[ $# -ge 1 ] && [ $# -le 2 ] || { echo "usage: $0 TAG [SHA256SUMS_FILE]" >&2; exit 2; }
TAG=$1
PINS=${QUIC_PINS_FILE:-$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)/quic-binary.pins}

if [ $# -eq 2 ]; then
  SUMS=$(cat "$2")
else
  SUMS=$(gh release download "$TAG" -R Snowyyyyyy1/snow-code -p SHA256SUMS -O -)
fi

pin_of() {
  local hash
  hash=$(awk -v name="snw-relay-quic-linux-$1" '$2 == name { print $1 }' <<<"$SUMS")
  grep -qE '^[0-9a-f]{64}$' <<<"$hash" || { echo "error: no SHA-256 for snw-relay-quic-linux-$1 in release $TAG" >&2; exit 1; }
  printf '%s' "$hash"
}
X86=$(pin_of x86_64)
ARM=$(pin_of aarch64)

cat > "$PINS" <<PINS_FILE
# The release that holds the prebuilt QUIC sidecar, and each architecture's SHA-256 of it.
# install.sh --quic downloads snw-relay-quic-linux-<arch> from that release and refuses a binary
# whose hash differs. Fill this in with scripts/pin-quic-binary.sh once a release publishes the
# binaries; until then --quic needs --quic-binary PATH.
QUIC_RELEASE_TAG=$TAG
QUIC_SHA256_x86_64=$X86
QUIC_SHA256_aarch64=$ARM
PINS_FILE
echo "pinned $TAG in $PINS"
