# Push gateway

The push gateway sends Apple push notifications for Snow Code hosts. It is the only place that holds the owner's APNs Auth Key (`.p8`).

Use it for phones with no T3 account. Each phone registers its APNs device token with each host it has paired with (`directPush.registerDevice`), and the host keeps a list of those phones. When a thread moves into approval, input, completion or failure, the host sends one alert per phone to the gateway. The gateway signs the APNs request and sends it. Phones signed in to a T3 account use the T3 relay instead.

```
phone ──registers token──▶ host (apps/server, DirectPush)
host ──POST /v1/alerts, Bearer <host token>──▶ push gateway ──HTTP/2, ES256 JWT──▶ APNs ──▶ phone
```

Hosts never hold the key. To add a host, mint it a token. You do not need to copy the key to it.

## Wire contract

The contract is `packages/contracts/src/pushGateway.ts`.

- `POST /v1/alerts` with `Authorization: Bearer <host token>` and a JSON body `{ deviceToken, bundleId, apsEnvironment, alert: { title, body, environmentId, threadId, deepLink } }`.
- The reply is `200 { outcome, apsEnvironment, reason }`:
  - `delivered`: APNs accepted the alert. `apsEnvironment` is the environment that worked. A development-signed build gets sandbox tokens even when it reports production, so on `BadDeviceToken` the gateway tries the other environment. The host saves the environment that worked.
  - `unregister`: the token is dead for this app. The host forgets the phone.
  - `failed`: APNs refused this alert. The host tries again with the next alert.
- Other replies:
  - `401`: the token is unknown.
  - `403 unknown-bundle-id`: the topic is not in `bundleIds`.
  - `403 device-in-another-group`: see trust groups below.
  - `400`: the body is malformed.
  - `502`: the gateway could not reach APNs.
- `GET /healthz` answers `{ "ok": true }` and needs no token.

The gateway refreshes the provider token (ES256 JWT) every 50 minutes. If APNs answers `ExpiredProviderToken` or `InvalidProviderToken`, the gateway signs a new token and retries once.

## Trust groups

Every host token belongs to one group. A phone joins the group of the first host that delivers to it. After that, hosts of other groups get `403` for that phone. The record is in `deviceGroupsFile`. When APNs reports a token as dead, the gateway removes the record.

A group is one trust domain, such as the hosts of one person. To serve a second person, give that person's hosts a different group. They can then never push to the first person's phones, even if they learn a device token.

## Config

Copy `config.example.json`:

- `listen`: where the gateway serves plain HTTP. Bind it to loopback and put TLS in front of it (nginx below).
- `apns.teamId`, `apns.keyId`: the IDs Apple issued with the key.
- `apns.keyFile`: the `.p8`. A relative path starts at the config file's directory.
- `bundleIds`: the app topics the gateway serves. A host cannot address any other topic.
- `deviceGroupsFile`: the trust-group record. If you omit it, the gateway uses `device-groups.json` beside the config file.
- `hosts`: `{ name, group, tokenSha256 }` for each host. To make one:

```sh
node push-gateway.mjs token <host-name> <group>
```

The command prints the token once and the config entry to paste into `hosts`. The gateway keeps only the SHA-256. To revoke a host, remove its entry and restart the gateway.

## Deploy (systemd)

Build the single-file bundle (`dist/push-gateway.mjs`) on any machine:

```sh
pnpm --filter @t3tools/push-gateway build
```

On the VPS (Node 22 or later):

```sh
useradd --system --no-create-home --shell /usr/sbin/nologin push-gateway
install -d -m 755 /opt/push-gateway
install -m 644 push-gateway.mjs /opt/push-gateway/
install -d -m 750 -o root -g push-gateway /etc/push-gateway
# Put config.json and the key in /etc/push-gateway, owned root:push-gateway, mode 640.
install -m 644 push-gateway.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now push-gateway
```

The unit runs the gateway as `push-gateway`. The service can read `/etc/push-gateway` and write only its state directory, `/var/lib/push-gateway`.

Put nginx in front of the gateway. Get a Let's Encrypt certificate with `--deploy-hook "systemctl reload nginx"` so that a renewal reloads nginx. Then proxy `https://push.example.com` to the `listen` address and set `client_max_body_size 32k`.

## Host setup

A host reads two values from its secrets directory (`<userdata>/secrets`, mode 600):

- `push-gateway-url.bin`: the gateway origin, for example `https://push.snw.moe`.
- `push-gateway-token.bin`: the token minted for this host.

The host reads them again on the next phone registration, or within a minute. If either value is missing, the phone's settings show "missing credentials" for that host.
