#!/usr/bin/env bash
# install.sh — one-command deployment of the Snow Code VPS relay on a Linux host.
#
#   sudo infra/vps-relay/install.sh --relay-name relay.example.com --host mini.relay.example.com
#
# What the script does, in order:
#   1. installs Docker when it is missing (the get.docker.com convenience script)
#   2. copies the certificate for the relay name into /etc/vps-relay/tls
#   3. builds the relay image from this repository checkout
#   4. mints one secret per host and writes /etc/vps-relay/config.json
#   5. writes /etc/vps-relay/docker-compose.yml and starts the service
#
# With --behind-nginx, nginx keeps port 443, terminates outer Let's Encrypt TLS 1.3
# inside `http {}`, and proxies raw HTTP/1.1 + WebSocket traffic to the relay's local
# L7 blind-relay listener on 127.0.0.1:28444 (see infra/vps-relay/nginx/snow-relay-http.conf).
# Application payloads remain end-to-end encrypted inside POST /_e2ee/v1/http and GET /ws?e2ee=1.
#
# What it cannot do, because no script on this machine can: point DNS at this
# server and satisfy a certificate authority's domain check. Both are listed
# as numbered steps in the output and in docs/user/self-hosted-relay.md.
set -euo pipefail

CONFIG_DIR=/etc/vps-relay
IMAGE=t3-vps-relay:local
REPO_ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)

RELAY_NAME=""
CERT_FILE=""
KEY_FILE=""
CERT_GIVEN=0
INSTALL_DOCKER=1
FORCE_CONFIG=0
SKIP_START=0
BEHIND_NGINX=0
QUIC=0
QUIC_BINARY=""
PORT=""
HTTP_PORT=""
HOSTS=()

usage() {
  cat <<'EOF'
Usage: install.sh --relay-name NAME --host NAME [HOST ...] [options]

Required on first install:
  --relay-name NAME     the relay's own DNS name (host agent mux + webhook ingress)
  --host NAME           a host served by this relay; repeat for several hosts

Options:
  --cert PATH           certificate chain PEM for the relay name
                        (default: /etc/letsencrypt/live/<relay-name>/fullchain.pem)
  --key PATH            private key PEM (default: privkey.pem beside the certificate)
  --port N              TCP port for the relay's TLS agent/webhook listener
                        (default: existing port, or 443; 8443 with --behind-nginx)
  --http-port N         loopback TCP port for the L7 blind HTTP/WS relay listener
                        (default: existing httpPort, or 28444 with --behind-nginx)
  --behind-nginx        share port 443 with nginx `http {}`: nginx terminates outer TLS 1.3
                        for host names and proxies raw HTTP/1.1 + WebSocket to 127.0.0.1:28444
                        (app payloads stay E2EE). Writes /etc/vps-relay/nginx-http.conf for you
                        to include inside `http {}`; nginx itself is never edited
  --quic                add the optional QUIC sidecar: download the prebuilt binary pinned in
                        quic-binary.pins (checked against its SHA-256; nothing is compiled),
                        publish its UDP port and, on a new install, enable it in config.json.
                        A rerun without the flag keeps QUIC if the config enables it
  --quic-binary PATH    use this static snw-relay-quic instead of the pinned download
                        (implies --quic)
  --no-install-docker   fail instead of installing Docker when missing
  --force-config        overwrite an existing /etc/vps-relay/config.json
  --skip-start          write configuration but do not start the service
EOF
}

need_value() { [ $# -ge 2 ] || { echo "Missing value for $1" >&2; exit 2; }; }

while [ $# -gt 0 ]; do
  case "$1" in
    --relay-name) need_value "$@"; RELAY_NAME=$2; shift 2 ;;
    --host) need_value "$@"; HOSTS+=("$2"); shift 2 ;;
    --cert) need_value "$@"; CERT_FILE=$2; CERT_GIVEN=1; shift 2 ;;
    --key) need_value "$@"; KEY_FILE=$2; CERT_GIVEN=1; shift 2 ;;
    --port) need_value "$@"; PORT=$2; shift 2 ;;
    --http-port) need_value "$@"; HTTP_PORT=$2; shift 2 ;;
    --behind-nginx) BEHIND_NGINX=1; shift ;;
    --quic) QUIC=1; shift ;;
    --quic-binary) need_value "$@"; QUIC_BINARY=$2; QUIC=1; shift 2 ;;
    --no-install-docker) INSTALL_DOCKER=0; shift ;;
    --force-config) FORCE_CONFIG=1; shift ;;
    --skip-start) SKIP_START=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*"; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }
HOSTNAME_RE='^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'

[ "$(id -u)" = 0 ] || fail "run as root, e.g. sudo $0 $*"
[ "$(uname -s)" = Linux ] || fail "this installer targets Linux hosts with Docker"

if [ -f "$CONFIG_DIR/config.json" ] && [ "$FORCE_CONFIG" = 0 ]; then
  EXISTING=1
  QUIC_NOTE_EXISTING=0
  # An upgrade run only needs the relay name for certificate lookup; read it back.
  if [ -z "$RELAY_NAME" ]; then
    RELAY_NAME=$(grep -o '"relayName"[^,}]*' "$CONFIG_DIR/config.json" | sed 's/.*: *"//; s/"$//' || true)
    [ -n "$RELAY_NAME" ] || fail "could not read relayName from $CONFIG_DIR/config.json; pass --relay-name"
  fi
  if [ -z "$PORT" ]; then
    PORT=$(grep -o '"port"[^,}]*' "$CONFIG_DIR/config.json" | head -n 1 | sed 's/.*: *//; s/[^0-9].*$//' || true)
    grep -qE '^[0-9]+$' <<<"$PORT" || fail "could not read listen.port from $CONFIG_DIR/config.json; pass --port"
  fi
  EXISTING_HTTP_PORT=$(grep -o '"httpPort"[^,}]*' "$CONFIG_DIR/config.json" | head -n 1 | sed 's/.*: *//; s/[^0-9].*$//' || true)
  # A rerun keeps the L7 behind-nginx mode when config.json already defines listen.httpPort.
  if grep -qE '^[0-9]+$' <<<"$EXISTING_HTTP_PORT"; then
    BEHIND_NGINX=1
    if [ -z "$HTTP_PORT" ]; then HTTP_PORT=$EXISTING_HTTP_PORT; fi
  elif [ "$BEHIND_NGINX" = 1 ]; then
    cat >&2 <<EOF
error: --behind-nginx cannot change an existing relay: $CONFIG_DIR/config.json has no
"httpPort" configured for the L7 blind HTTP/WS listener.

To move this relay behind nginx without minting new host secrets:
  1. set "listen" in $CONFIG_DIR/config.json to
       { "host": "0.0.0.0", "port": 8443, "httpHost": "0.0.0.0", "httpPort": 28444 }
  2. rerun this script with --behind-nginx (it publishes 127.0.0.1:28444 and writes nginx-http.conf)
  3. include $CONFIG_DIR/nginx-http.conf inside \`http {}\` in nginx.conf and reload nginx
Or reinstall with --force-config, which mints new host secrets.
EOF
    exit 1
  fi
  # A rerun keeps QUIC when the config turned it on, so an upgrade cannot silently drop it.
  if tr -d '\n' < "$CONFIG_DIR/config.json" | grep -qE '"quic" *: *\{[^}]*"enabled" *: *true'; then
    QUIC=1
  elif [ "$QUIC" = 1 ]; then
    QUIC_NOTE_EXISTING=1
  fi
  if [ ${#HOSTS[@]} -gt 0 ]; then
    say "note: $CONFIG_DIR/config.json exists and is kept; --host is ignored."
    say "      add hosts by editing the file or rerun with --force-config (mints new secrets)."
    HOSTS=()
  fi
else
  EXISTING=0
  QUIC_NOTE_EXISTING=0
  [ -n "$RELAY_NAME" ] || fail "--relay-name is required (see --help)"
  [ ${#HOSTS[@]} -gt 0 ] || fail "at least one --host is required (see --help)"
fi

if [ -n "$HTTP_PORT" ]; then
  BEHIND_NGINX=1
fi
if [ -z "$PORT" ]; then
  if [ "$BEHIND_NGINX" = 1 ]; then PORT=8443; else PORT=443; fi
fi
if [ "$BEHIND_NGINX" = 1 ] && [ -z "$HTTP_PORT" ]; then
  HTTP_PORT=28444
fi

[ "$BEHIND_NGINX" = 0 ] || [ "$PORT" != 443 ] || fail "behind nginx the relay agent/webhook port must differ from 443, which nginx owns (the default is 8443)"
grep -qE "$HOSTNAME_RE" <<<"$RELAY_NAME" || fail "--relay-name must be a DNS name like relay.example.com"
grep -qE '^[0-9]+$' <<<"$PORT" && [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || fail "--port must be a TCP port number"
if [ -n "$HTTP_PORT" ]; then
  grep -qE '^[0-9]+$' <<<"$HTTP_PORT" && [ "$HTTP_PORT" -ge 1 ] && [ "$HTTP_PORT" -le 65535 ] || fail "--http-port must be a TCP port number"
  [ "$HTTP_PORT" != "$PORT" ] || fail "--http-port must differ from --port"
fi
for name in ${HOSTS[@]+"${HOSTS[@]}"}; do
  grep -qE "$HOSTNAME_RE" <<<"$name" || fail "host name must be a DNS name like mini.relay.example.com"
  [ "$name" != "$RELAY_NAME" ] || fail "a host name must differ from the relay name (cookies do not separate by port)"
done

# --- 1. Docker ----------------------------------------------------------------

if ! command -v docker >/dev/null 2>&1; then
  [ "$INSTALL_DOCKER" = 1 ] || fail "docker is not installed and --no-install-docker was given"
  say "installing Docker with the get.docker.com convenience script..."
  curl -fsSL https://get.docker.com | sh
fi
docker compose version >/dev/null 2>&1 || fail "docker is present but the compose plugin is missing (install docker-compose-plugin or a current Docker)"
docker info >/dev/null 2>&1 || {
  if command -v systemctl >/dev/null 2>&1; then systemctl start docker || true; fi
  docker info >/dev/null 2>&1 || fail "the Docker daemon is not running"
}

# --- 2. Certificate for the relay name -----------------------------------------
# The certificate must be issued by a public CA: hosts dial the relay and verify
# its certificate against the system trust store. The script never issues one
# itself; it copies an existing certificate, defaulting to certbot's layout.

if [ -z "$CERT_FILE" ]; then
  CERT_FILE="/etc/letsencrypt/live/$RELAY_NAME/fullchain.pem"
  KEY_FILE=${KEY_FILE:-"/etc/letsencrypt/live/$RELAY_NAME/privkey.pem"}
fi
if [ "$CERT_GIVEN" = 0 ] \
  && { [ ! -r "$CERT_FILE" ] || [ ! -r "${KEY_FILE:-/dev/null}" ]; } \
  && [ -r "$CONFIG_DIR/tls/relay.crt" ] && [ -r "$CONFIG_DIR/tls/relay.key" ]; then
  # Upgrade rerun: the copies from the first install are still there.
  CERT_FILE="$CONFIG_DIR/tls/relay.crt"
  KEY_FILE="$CONFIG_DIR/tls/relay.key"
fi
if [ ! -r "$CERT_FILE" ] || [ ! -r "${KEY_FILE:-/dev/null}" ]; then
  if [ "$BEHIND_NGINX" = 1 ]; then
    # nginx already owns port 80, so certbot answers through its web root.
    CERTBOT_COMMAND="certbot certonly --webroot -w /var/www/html -d $RELAY_NAME   (your site's web root)"
  else
    CERTBOT_COMMAND="certbot certonly --standalone --http-01 -d $RELAY_NAME"
  fi
  cat >&2 <<EOF
error: no certificate for $RELAY_NAME found.
  looked at: $CERT_FILE and ${KEY_FILE:-<unset>}

A host validates this certificate against the public CA system store, so a
self-signed certificate will not do. The usual way is Let's Encrypt with the
HTTP-01 challenge, which needs only port 80:

  1. point an A/AAAA record for $RELAY_NAME at this server and wait for DNS
  2. apt-get install certbot   (or your distribution's package)
  3. $CERTBOT_COMMAND
  4. rerun this script

If you terminate port 80 with something else, use DNS-01 or copy a certificate
you already have with --cert/--key. If your zone carries CAA records, they must
permit the CA you choose or issuance is refused.
EOF
  exit 1
fi
command -v openssl >/dev/null 2>&1 || fail "openssl is required to validate certificates"
openssl x509 -in "$CERT_FILE" -noout -checkhost "$RELAY_NAME" >/dev/null 2>&1 \
  || fail "$CERT_FILE is not valid for $RELAY_NAME"
openssl x509 -in "$CERT_FILE" -noout -checkend 86400 >/dev/null 2>&1 \
  || fail "$CERT_FILE expires within a day; renew it first"

# --- 3. Build the image ----------------------------------------------------------

# QUIC listens on UDP. Hosts dial the port in the relay's endpoint URL (PORT),
# so check before the build that nothing else holds that UDP port.
UDP_PUBLIC=$PORT
if [ "$QUIC" = 1 ]; then
  own=$(docker ps -q --filter "label=com.docker.compose.project=t3-vps-relay" --filter "publish=$UDP_PUBLIC/udp" 2>/dev/null || true)
  if [ -z "$own" ] && command -v ss >/dev/null 2>&1 && [ -n "$(ss -H -lun "sport = :$UDP_PUBLIC" 2>/dev/null)" ]; then
    fail "UDP port $UDP_PUBLIC is already in use. QUIC needs it free; rerun without --quic to keep the relay on TCP only."
  fi
fi

# The sidecar is a prebuilt static binary the image build copies in, so a small VPS never compiles
# Rust. The checkout's quic-bin directory is its only way into the build context.
QUIC_BIN_DIR="$REPO_ROOT/infra/vps-relay/quic-bin"
fetch_quic_binary() {
  rm -rf "$QUIC_BIN_DIR"
  mkdir -p "$QUIC_BIN_DIR"
  if [ -n "$QUIC_BINARY" ]; then
    [ -f "$QUIC_BINARY" ] || fail "--quic-binary: $QUIC_BINARY is not a file"
    cp "$QUIC_BINARY" "$QUIC_BIN_DIR/snw-relay-quic"
  else
    local arch pins want_var want tag url got
    case "$(uname -m)" in
      x86_64) arch=x86_64 ;;
      aarch64|arm64) arch=aarch64 ;;
      *) fail "there is no prebuilt QUIC sidecar for $(uname -m); rerun without --quic" ;;
    esac
    pins=${RELAY_QUIC_PINS_FILE:-$REPO_ROOT/infra/vps-relay/quic-binary.pins}
    tag=$(sed -n 's/^QUIC_RELEASE_TAG=//p' "$pins")
    want_var=QUIC_SHA256_$arch
    want=$(sed -n "s/^$want_var=//p" "$pins")
    if [ -z "$tag" ] || [ -z "$want" ]; then
      fail "this checkout pins no prebuilt QUIC sidecar for $arch ($pins). Update the checkout, or pass --quic-binary PATH, or rerun without --quic."
    fi
    command -v curl >/dev/null 2>&1 || fail "curl is required to download the QUIC sidecar"
    url="${RELAY_QUIC_BASE_URL:-https://github.com/Snowyyyyyy1/snow-code/releases/download}/$tag/snw-relay-quic-linux-$arch"
    say "downloading the QUIC sidecar ($tag, $arch)..."
    curl -fsSL --retry 3 --connect-timeout 15 -o "$QUIC_BIN_DIR/snw-relay-quic" "$url" \
      || fail "could not download $url"
    got=$(sha256sum "$QUIC_BIN_DIR/snw-relay-quic" | cut -d' ' -f1)
    [ "$got" = "$want" ] || fail "the downloaded QUIC sidecar has SHA-256 $got, but this checkout pins $want. Nothing was installed."
  fi
  chmod 755 "$QUIC_BIN_DIR/snw-relay-quic"
}
cleanup_quic_binary() { rm -rf "$QUIC_BIN_DIR"; }
trap cleanup_quic_binary EXIT

TARGET=relay
if [ "$QUIC" = 1 ]; then
  TARGET=relay-quic
  fetch_quic_binary
fi
say "building $IMAGE ($TARGET) from $REPO_ROOT (first build takes a few minutes)..."
export DOCKER_BUILDKIT=1
docker build --pull --target "$TARGET" -f "$REPO_ROOT/infra/vps-relay/Dockerfile" -t "$IMAGE" "$REPO_ROOT" \
  || fail "image build failed (output above)"

# --- 4. Configuration ------------------------------------------------------------

mkdir -p "$CONFIG_DIR/tls"
# cp -L resolves the symlinks certbot keeps in live/, because only the target
# directory reaches the container. Skip when reusing the copies already there.
[ "$CERT_FILE" = "$CONFIG_DIR/tls/relay.crt" ] || cp -L "$CERT_FILE" "$CONFIG_DIR/tls/relay.crt"
[ "$KEY_FILE" = "$CONFIG_DIR/tls/relay.key" ] || cp -L "$KEY_FILE" "$CONFIG_DIR/tls/relay.key"
# The container reads these as uid 1000. The key is readable by that uid only.
chown 1000:1000 "$CONFIG_DIR/tls/relay.crt" "$CONFIG_DIR/tls/relay.key"
chmod 0644 "$CONFIG_DIR/tls/relay.crt"
chmod 0600 "$CONFIG_DIR/tls/relay.key"

SECRET_LINES=()
if [ "$EXISTING" = 0 ]; then
  HOST_ENTRIES=""
  HTTP_LISTEN_FIELDS=""
  if [ "$BEHIND_NGINX" = 1 ]; then
    HTTP_LISTEN_FIELDS=", \"httpHost\": \"0.0.0.0\", \"httpPort\": $HTTP_PORT"
  fi
  QUIC_FIELD=""
  [ "$QUIC" = 0 ] || QUIC_FIELD=$',\n  "quic": { "enabled": true }'
  for name in "${HOSTS[@]}"; do
    OUT=$(docker run --rm "$IMAGE" secret "$name")
    SECRET=$(printf '%s\n' "$OUT" | sed -n '2s/^  //p')
    ENTRY=$(printf '%s\n' "$OUT" | sed -n '4s/^  //p')
    grep -qE '^[A-Za-z0-9_-]{43}$' <<<"$SECRET" || fail "unexpected secret output for $name"
    grep -qE '"secretSha256":"[0-9a-f]{64}"' <<<"$ENTRY" || fail "unexpected entry output for $name"
    SECRET_LINES+=("  host:     $name")
    SECRET_LINES+=("  secret:   $SECRET")
    [ -z "$HOST_ENTRIES" ] || HOST_ENTRIES="$HOST_ENTRIES,"
    HOST_ENTRIES="$HOST_ENTRIES
    $ENTRY"
  done
  cat > "$CONFIG_DIR/config.json" <<EOF
{
  "listen": { "host": "0.0.0.0", "port": $PORT$HTTP_LISTEN_FIELDS },
  "relayName": "$RELAY_NAME",
  "tls": { "certFile": "tls/relay.crt", "keyFile": "tls/relay.key" },
  "hooks": { "databaseFile": "/var/lib/vps-relay/hooks.sqlite" }$QUIC_FIELD,
  "hosts": [$HOST_ENTRIES
  ]
}
EOF
  # Hashes only, no secrets: readable by the container uid is enough.
  chmod 0644 "$CONFIG_DIR/config.json"
fi

# --- 5. Compose file and start -----------------------------------------------------

HTTP_PORT_LINE=""
if [ "$BEHIND_NGINX" = 1 ]; then
  HTTP_PORT_LINE='      # Loopback-only L7 blind HTTP/WS relay listener for nginx http {} proxy_pass.
      - "127.0.0.1:'"$HTTP_PORT:$HTTP_PORT"'"
'
fi
UDP_PORT_LINE=""
if [ "$QUIC" = 1 ]; then
  UDP_PORT_LINE='      # UDP for the QUIC link. Hosts dial the endpoint port.
      - "'"$UDP_PUBLIC:$PORT"'/udp"
'
fi
cat > "$CONFIG_DIR/docker-compose.yml" <<EOF
# Generated by install.sh. The control surface is:
#   docker compose -f /etc/vps-relay/docker-compose.yml up -d|stop|logs -f|ps
name: t3-vps-relay

services:
  relay:
    image: t3-vps-relay:local
    # Node as PID 1 never receives SIGTERM (Linux delivers no unhandled signal
    # to PID 1), so without this every stop waits out the full kill timeout.
    init: true
    restart: unless-stopped
    ports:
      - "$PORT:$PORT"
$HTTP_PORT_LINE$UDP_PORT_LINE    # A stop lets the relay drain open streams (8 s) before Docker kills it.
    stop_grace_period: 15s
    volumes:
      - /etc/vps-relay/config.json:/etc/vps-relay/config.json:ro
      - /etc/vps-relay/tls:/etc/vps-relay/tls:ro
      - hooks-data:/var/lib/vps-relay
    healthcheck:
      # A TLS handshake against the relay name proves the listener and the
      # certificate both work, and logs nothing because no HTTP byte follows.
      test:
        - CMD
        - node
        - -e
        - "const c=require('/etc/vps-relay/config.json');const n=require('node:net').connect(c.listen.port,'127.0.0.1',()=>{require('node:tls').connect({socket:n,servername:c.relayName,rejectUnauthorized:false},()=>process.exit(0)).on('error',()=>process.exit(1))});n.on('error',()=>process.exit(1))"
      interval: 30s
      timeout: 5s
      start_period: 5s
      retries: 3

volumes:
  hooks-data:
EOF

if [ "$SKIP_START" = 0 ]; then
  docker compose -f "$CONFIG_DIR/docker-compose.yml" up -d >/dev/null
  say "waiting for the relay to report healthy..."
  deadline=$((SECONDS + 45))
  status=""
  while [ $SECONDS -lt $deadline ]; do
    container=$(docker compose -f "$CONFIG_DIR/docker-compose.yml" ps -q relay 2>/dev/null || true)
    [ -n "$container" ] && status=$(docker inspect --format '{{.State.Health.Status}}' "$container" 2>/dev/null || true)
    [ "$status" = healthy ] && break
    [ "$status" = unhealthy ] && break
    sleep 1
  done
  if [ "$status" != healthy ]; then
    say "the container did not report healthy; recent logs:"
    docker compose -f "$CONFIG_DIR/docker-compose.yml" logs --tail 20 relay >&2 || true
    fail "startup check failed (status: ${status:-no container})"
  fi
fi

if [ "$SKIP_START" = 0 ]; then
  say ""
  if [ "$BEHIND_NGINX" = 1 ]; then
    say "The relay is installed and healthy (agent TLS on port $PORT, L7 HTTP blind relay on 127.0.0.1:$HTTP_PORT)."
  else
    say "The relay is installed and healthy on port $PORT."
  fi
else
  say ""
  say "The relay is installed and not started (--skip-start)."
  say "Start it with: docker compose -f $CONFIG_DIR/docker-compose.yml up -d"
fi
if [ "$PORT" = 443 ]; then
  ENDPOINT_URL="https://$RELAY_NAME"
else
  ENDPOINT_URL="https://$RELAY_NAME:$PORT"
fi
NGINX_NOTE=""

if [ "$BEHIND_NGINX" = 1 ]; then
  HOST_SERVER_NAMES=""
  for name in $(grep -o '"name": *"[^"]*"' "$CONFIG_DIR/config.json" | sed 's/.*: *"//; s/"$//'); do
    HOST_SERVER_NAMES="${HOST_SERVER_NAMES:+$HOST_SERVER_NAMES }$name"
  done
  [ -n "$HOST_SERVER_NAMES" ] || HOST_SERVER_NAMES="*.r2.relay.example.com"
  awk -v names="$HOST_SERVER_NAMES" -v port="$HTTP_PORT" '
    {
      sub(/127\.0\.0\.1:28444/, "127.0.0.1:" port)
      sub(/server_name \*\.r2\.relay\.example\.com;/, "server_name " names ";")
      print
    }
  ' "$REPO_ROOT/infra/vps-relay/nginx/snow-relay-http.conf" > "$CONFIG_DIR/nginx-http.conf"
  # Ends with a newline, which leaves a blank line before the next section.
  NGINX_NOTE="
nginx keeps port 443, terminates outer Let's Encrypt TLS 1.3 for your host names,
and proxies raw HTTP/1.1 + WebSocket to 127.0.0.1:$HTTP_PORT (application payloads stay
end-to-end encrypted inside /_e2ee/v1/http and /ws?e2ee=1). Existing nginx sites on
port 443 do not need to change. Nothing in nginx was edited. To enable it:
  1. point ssl_certificate / ssl_certificate_key in $CONFIG_DIR/nginx-http.conf at
     your Let's Encrypt certificate covering: $HOST_SERVER_NAMES
  2. include $CONFIG_DIR/nginx-http.conf inside \`http {}\` in nginx.conf
  3. nginx -t && nginx -s reload
"
fi

if [ "$QUIC_NOTE_EXISTING" = 1 ]; then
  say ""
  say "QUIC: the image has the sidecar and UDP $UDP_PUBLIC is published, but $CONFIG_DIR/config.json is kept"
  say "      as it is. Add \"quic\": { \"enabled\": true } to it and restart to turn QUIC on."
fi

if [ ${#SECRET_LINES[@]} -gt 0 ]; then
  cat <<EOF
Host secrets — shown once, stored nowhere on the relay (only their SHA-256 is):
$(printf '%s\n' "${SECRET_LINES[@]}")

Enter each secret on its host under the VPS relay settings together with
endpoint $ENDPOINT_URL and the host name you chose.
EOF
fi
cat <<EOF

DNS checklist — no script can do this part for you:
  1. an A (and/or AAAA) record for $RELAY_NAME pointing at this server.
  2. one record per host name pointing at this same server — clients reach
     hosts through the relay, never directly.
  3. Keep port 80 reachable if you renew with certbot's HTTP-01, and copy the
     renewed certificate into $CONFIG_DIR/tls/ (a renewal hook can do this —
     see docs/user/self-hosted-relay.md).
$NGINX_NOTE
Webhooks for a host are accepted at:
  $ENDPOINT_URL/v1/hooks/<host>/<hookId>/<token>

Operate:
  docker compose -f $CONFIG_DIR/docker-compose.yml logs -f   # JSON event log
  docker compose -f $CONFIG_DIR/docker-compose.yml restart   # after cert renewal
  sudo $REPO_ROOT/infra/vps-relay/install.sh   # upgrade after git pull
EOF
