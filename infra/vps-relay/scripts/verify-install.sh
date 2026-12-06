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
    'apk add --no-cache bash openssl >/dev/null && bash /repo/infra/vps-relay/scripts/verify-install.sh --inside'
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
  build) exit 0 ;;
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

failures=0
check() {
  if eval "$2"; then echo "  pass  $1"; else echo "  FAIL  $1"; failures=$((failures + 1)); fi
}
install() { bash /repo/infra/vps-relay/install.sh --cert /tmp/cert.pem --key /tmp/key.pem "$@" >/tmp/install.out 2>&1; }
fresh() { rm -rf /etc/vps-relay; : > /tmp/docker.log; }
COMPOSE=/etc/vps-relay/docker-compose.yml
CONFIG=/etc/vps-relay/config.json

echo "plain install"
fresh
install --relay-name relay.example.com --host mini.relay.example.com
check "builds the TCP-only target" 'grep -q -- "--target relay " /tmp/docker.log'
check "publishes no UDP port" '! grep -q "/udp" $COMPOSE'
check "leaves QUIC out of the config" '! grep -q quic $CONFIG'

echo "install with --quic"
fresh
install --quic --relay-name relay.example.com --host mini.relay.example.com
check "builds the QUIC target" 'grep -q -- "--target relay-quic" /tmp/docker.log'
check "publishes the UDP port" 'grep -q "\"443:443/udp\"" $COMPOSE'
check "enables QUIC in the config" 'tr -d "\n" < $CONFIG | grep -qE "\"quic\" *: *\{ *\"enabled\": true"'

echo "rerun without --quic keeps QUIC"
: > /tmp/docker.log
install
check "builds the QUIC target again" 'grep -q -- "--target relay-quic" /tmp/docker.log'
check "still publishes the UDP port" 'grep -q "\"443:443/udp\"" $COMPOSE'

echo "install with --quic behind nginx"
fresh
install --quic --behind-nginx --relay-name relay.example.com --host mini.relay.example.com
check "maps public UDP 443 to the relay's port" 'grep -q "\"443:28443/udp\"" $COMPOSE'
check "keeps TCP on loopback" 'grep -q "\"127.0.0.1:28443:28443\"" $COMPOSE'

echo "behind nginx without --quic"
fresh
install --behind-nginx --relay-name relay.example.com --host mini.relay.example.com
check "publishes no UDP port" '! grep -q "/udp" $COMPOSE'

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

echo
if [ "$failures" -eq 0 ]; then echo "all install checks passed"; else echo "$failures install check(s) failed"; exit 1; fi
