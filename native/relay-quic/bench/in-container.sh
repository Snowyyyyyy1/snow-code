#!/bin/sh
# Runs inside the container started by run.sh. `delay` applies to each direction on lo, so the
# round trip is twice BENCH_DELAY_MS. The MTU is lowered to 1500 so TCP and QUIC lose packets of
# the same size.
set -eu
apt-get update -qq >/dev/null && apt-get install -y -qq iproute2 >/dev/null
mkdir -p /work && cd /work
cp -r /src/Cargo.toml /src/Cargo.lock /src/src /src/examples /src/tests . 2>/dev/null || true
cargo build --locked --release --example netem_bench >&2
bench=/work/target/release/examples/netem_bench
ip link set lo mtu 1500
for loss in "${@:-0 1 2 5}"; do
  for loss in $loss; do
    tc qdisc replace dev lo root netem delay "${BENCH_DELAY_MS}ms" loss "${loss}%" rate "$BENCH_RATE" limit 3000
    for transport in tcp quic-cubic quic-bbr; do
      echo "loss=${loss}% transport=${transport}" >&2
      "$bench" "$transport" | sed "s/^{/{\"lossPercent\":${loss},/"
    done
  done
done
