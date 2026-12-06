#!/bin/sh
# Runs the transport comparison under tc netem inside a Linux container.
#
#   native/relay-quic/bench/run.sh [loss-percent ...]     default: 0 1 2 5
#
# Needs Docker. Output is one JSON line per measurement, tagged with the loss rate.
set -eu
here="$(cd "$(dirname "$0")/.." && pwd)"
docker run --rm --cap-add NET_ADMIN \
  -v "$here":/src:ro \
  -v snw-relay-quic-cargo:/usr/local/cargo/registry \
  -v snw-relay-quic-target:/work/target \
  -e BENCH_DELAY_MS="${BENCH_DELAY_MS:-75}" \
  -e BENCH_RATE="${BENCH_RATE:-100mbit}" \
  rust:1-bookworm sh /src/bench/in-container.sh "$@"
