#!/usr/bin/env bash
# Runs install.sh against stand-ins for Docker and ss inside a throwaway Alpine container, and
# checks what the installer would build, publish and write in each mode. It needs Docker on the
# machine that runs it and touches nothing else:
#
#   bash infra/vps-relay/scripts/verify-install.sh
set -euo pipefail

REPO_ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd)

if [ "${1:-}" != "--inside" ]; then
  exec docker run --rm -v "$REPO_ROOT:/repo:ro" alpine:3.21 sh -c \
    'apk add --no-cache bash openssl curl >/dev/null && bash /repo/infra/vps-relay/scripts/verify-install.sh --inside'
fi

mkdir -p /shim
cat > /shim/docker <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >> /tmp/docker.log
case "$1 $2" in
  "compose version"|"info "*) exit 0 ;;
esac
case "$1" in
  info) exit 0 ;;
  build)
    # What the image build would copy in: the staged sidecar, if there is one.
    staged=/work/infra/vps-relay/quic-bin/snw-relay-quic
    if [ -f "$staged" ]; then echo "staged $(sha256sum "$staged" | cut -d' ' -f1)" >> /tmp/docker.log; fi
    exit 0 ;;
  ps) printf '%s' "${FAKE_OWN:-}"; exit 0 ;;
  inspect) echo healthy; exit 0 ;;
  run)
    name=${@: -1}
    printf 'Secret for %s:\n  %s\nAdd this entry to "hosts":\n  {"name":"%s","secretSha256":"%s"}\n' \
      "$name" "$(printf 'A%.0s' $(seq 43))" "$name" "$(printf 'a%.0s' $(seq 64))"
    exit 0 ;;
  compose)
    case "$*" in
      *" ps -q"*) echo cid ;;
    esac
    exit 0 ;;
esac
EOF
cat > /shim/ss <<'EOF'
#!/usr/bin/env bash
[ "${FAKE_UDP_BUSY:-0}" = 0 ] || echo "UNCONN 0 0 0.0.0.0:443 0.0.0.0:*"
EOF
chmod +x /shim/docker /shim/ss
export PATH="/shim:$PATH"

openssl req -x509 -newkey rsa:2048 -nodes -keyout /tmp/key.pem -out /tmp/cert.pem -days 30 \
  -subj "/CN=relay.example.com" -addext "subjectAltName=DNS:relay.example.com" 2>/dev/null

# install.sh stages the sidecar inside its checkout, which the mount keeps read-only, so it runs from a copy.
mkdir -p /work/infra
cp -R /repo/infra/vps-relay /work/infra/vps-relay
case "$(uname -m)" in aarch64|arm64) ARCH=aarch64 ;; *) ARCH=x86_64 ;; esac
mkdir -p /tmp/release/v-test
printf 'not really an executable' > "/tmp/release/v-test/snw-relay-quic-linux-$ARCH"
GOOD=$(sha256sum "/tmp/release/v-test/snw-relay-quic-linux-$ARCH" | cut -d' ' -f1)
export RELAY_QUIC_BASE_URL=file:///tmp/release
printf 'QUIC_RELEASE_TAG=v-test\nQUIC_SHA256_%s=%s\n' "$ARCH" "$GOOD" > /tmp/pins-good
printf 'QUIC_RELEASE_TAG=v-test\nQUIC_SHA256_%s=%s\n' "$ARCH" "$(printf 'f%.0s' $(seq 64))" > /tmp/pins-wrong
printf 'QUIC_RELEASE_TAG=\nQUIC_SHA256_x86_64=\nQUIC_SHA256_aarch64=\n' > /tmp/pins-empty
export RELAY_QUIC_PINS_FILE=/tmp/pins-good

failures=0
check() {
  if eval "$2"; then echo "  pass  $1"; else echo "  FAIL  $1"; failures=$((failures + 1)); fi
}
install() { bash /work/infra/vps-relay/install.sh --cert /tmp/cert.pem --key /tmp/key.pem "$@" >/tmp/install.out 2>&1; }
fresh() { rm -rf /etc/vps-relay; : > /tmp/docker.log; }
COMPOSE=/etc/vps-relay/docker-compose.yml
CONFIG=/etc/vps-relay/config.json
NGINX_HTTP=/etc/vps-relay/nginx-http.conf

echo "plain install"
fresh
install --relay-name relay.example.com --host mini.relay.example.com
check "builds the TCP-only target" 'grep -q -- "--target relay " /tmp/docker.log'
check "stages no sidecar" '! grep -q "^staged" /tmp/docker.log'
check "publishes no UDP port" '! grep -q "/udp" $COMPOSE'
check "leaves QUIC out of the config" '! grep -q quic $CONFIG'
check "leaves L7 httpPort out of plain install" '! grep -q httpPort $CONFIG && [ ! -e $NGINX_HTTP ]'

echo "install with --quic"
fresh
install --quic --relay-name relay.example.com --host mini.relay.example.com
check "builds the QUIC target" 'grep -q -- "--target relay-quic" /tmp/docker.log'
check "publishes the UDP port" 'grep -q "\"443:443/udp\"" $COMPOSE'
check "enables QUIC in the config" 'tr -d "\n" < $CONFIG | grep -qE "\"quic\" *: *\{ *\"enabled\": true"'
check "stages the pinned binary for the image build" 'grep -q "^staged $GOOD" /tmp/docker.log'
check "removes the staged binary afterwards" '[ ! -e /work/infra/vps-relay/quic-bin ]'

echo "--quic with a downloaded binary that differs from its pin"
fresh
if RELAY_QUIC_PINS_FILE=/tmp/pins-wrong install --quic --relay-name relay.example.com --host mini.relay.example.com; then
  echo "  FAIL  the installer should refuse"; failures=$((failures + 1))
else
  check "refuses and says why" 'grep -q "pins ffffffff" /tmp/install.out'
  check "builds nothing" '! grep -q "docker build" /tmp/docker.log'
  check "writes no compose file" '[ ! -e $COMPOSE ]'
  check "leaves no staged binary" '[ ! -e /work/infra/vps-relay/quic-bin ]'
fi

echo "--quic with no pin in this checkout"
fresh
if RELAY_QUIC_PINS_FILE=/tmp/pins-empty install --quic --relay-name relay.example.com --host mini.relay.example.com; then
  echo "  FAIL  the installer should refuse"; failures=$((failures + 1))
else
  check "says how to go on" 'grep -q "pins no prebuilt QUIC sidecar" /tmp/install.out'
  check "builds nothing" '! grep -q "docker build" /tmp/docker.log'
fi

echo "--quic-binary skips the download and the pin"
fresh
printf 'my own build' > /tmp/own-sidecar
OWN=$(sha256sum /tmp/own-sidecar | cut -d' ' -f1)
RELAY_QUIC_PINS_FILE=/tmp/pins-empty install --quic-binary /tmp/own-sidecar --relay-name relay.example.com --host mini.relay.example.com
check "stages that file" 'grep -q "^staged $OWN" /tmp/docker.log'
check "enables QUIC" 'grep -q "\"enabled\": true" $CONFIG'

echo "rerun without --quic keeps QUIC"
: > /tmp/docker.log
install
check "builds the QUIC target again" 'grep -q -- "--target relay-quic" /tmp/docker.log'
check "still publishes the UDP port" 'grep -q "\"443:443/udp\"" $COMPOSE'

echo "install with --quic behind nginx (L7 HTTP blind relay)"
fresh
install --quic --behind-nginx --relay-name relay.example.com --host mini.relay.example.com
check "publishes agent TLS on 8443" 'grep -q "\"8443:8443\"" $COMPOSE'
check "maps UDP 8443 for QUIC" 'grep -q "\"8443:8443/udp\"" $COMPOSE'
check "publishes L7 HTTP blind relay on loopback 28444" 'grep -q "\"127.0.0.1:28444:28444\"" $COMPOSE'
check "configures httpHost and httpPort without proxyProtocol" 'grep -q "\"httpHost\": \"0.0.0.0\", \"httpPort\": 28444" $CONFIG && ! grep -q proxyProtocol $CONFIG'
check "renders nginx-http.conf from snow-relay-http.conf" '[ -f $NGINX_HTTP ] && grep -q "server 127.0.0.1:28444;" $NGINX_HTTP && grep -q "server_name mini.relay.example.com;" $NGINX_HTTP'

echo "behind nginx without --quic"
fresh
install --behind-nginx --relay-name relay.example.com --host mini.relay.example.com
check "publishes no UDP port" '! grep -q "/udp" $COMPOSE'
check "publishes L7 HTTP on loopback 28444" 'grep -q "\"127.0.0.1:28444:28444\"" $COMPOSE'

echo "rerun keeps behind-nginx L7 mode"
: > /tmp/docker.log
install
check "keeps loopback 28444" 'grep -q "\"127.0.0.1:28444:28444\"" $COMPOSE'
check "keeps nginx-http.conf" '[ -f $NGINX_HTTP ] && grep -q "server 127.0.0.1:28444;" $NGINX_HTTP'

echo "--behind-nginx refuses port 443"
fresh
if install --behind-nginx --port 443 --relay-name relay.example.com --host mini.relay.example.com; then
  echo "  FAIL  the installer should refuse port 443 behind nginx"; failures=$((failures + 1))
else
  check "says port must differ from 443" 'grep -q "must differ from 443" /tmp/install.out'
fi

echo "--quic with UDP 443 taken"
fresh
if FAKE_UDP_BUSY=1 install --quic --relay-name relay.example.com --host mini.relay.example.com; then
  echo "  FAIL  the installer should refuse"; failures=$((failures + 1))
else
  check "refuses and says why" 'grep -q "UDP port 443 is already in use" /tmp/install.out'
  check "builds nothing" '! grep -q "docker build" /tmp/docker.log'
  check "writes no compose file" '[ ! -e $COMPOSE ]'
fi

echo "rerun of a relay that already publishes the port is not refused"
fresh
install --quic --relay-name relay.example.com --host mini.relay.example.com
check "accepts its own UDP port" 'FAKE_UDP_BUSY=1 FAKE_OWN=abc123 install'

echo "upgrade of an install that predates QUIC"
fresh
install --relay-name relay.example.com --host mini.relay.example.com
sed -i '/\/udp/d' $COMPOSE
: > /tmp/docker.log
install
check "stays TCP-only" '! grep -q "/udp" $COMPOSE && grep -q -- "--target relay " /tmp/docker.log'

echo "pinning a release"
H1=$(printf 'a%.0s' $(seq 64)); H2=$(printf 'b%.0s' $(seq 64))
printf '%s  snw-relay-quic-linux-x86_64\n%s  snw-relay-quic-linux-aarch64\n%s  other.dmg\n' "$H1" "$H2" "$H1" > /tmp/sums
QUIC_PINS_FILE=/tmp/pins-new bash /work/infra/vps-relay/scripts/pin-quic-binary.sh v9.9.9 /tmp/sums >/dev/null
check "writes the tag and both hashes" 'grep -q "^QUIC_RELEASE_TAG=v9.9.9$" /tmp/pins-new && grep -q "^QUIC_SHA256_x86_64=$H1$" /tmp/pins-new && grep -q "^QUIC_SHA256_aarch64=$H2$" /tmp/pins-new'
fresh
OUT=$(RELAY_QUIC_PINS_FILE=/tmp/pins-new RELAY_QUIC_BASE_URL=file:///nonexistent bash /work/infra/vps-relay/install.sh --quic --cert /tmp/cert.pem --key /tmp/key.pem --relay-name relay.example.com --host h.example.com 2>&1 || true)
check "install.sh downloads the pinned release" 'grep -q "snw-relay-quic-linux-.*v9.9.9\|v9.9.9/snw-relay-quic-linux" <<<"$OUT"'
printf '%s  other.dmg\n' "$H1" > /tmp/sums-bad
check "refuses a release without the sidecar" '! QUIC_PINS_FILE=/tmp/pins-bad bash /work/infra/vps-relay/scripts/pin-quic-binary.sh v1 /tmp/sums-bad 2>/dev/null && [ ! -e /tmp/pins-bad ]'

echo
if [ "$failures" -eq 0 ]; then echo "all install checks passed"; else echo "$failures install check(s) failed"; exit 1; fi
