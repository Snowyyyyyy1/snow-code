# syntax=docker/dockerfile:1
#
# Builds the VPS relay into a minimal runtime image. The build context is the
# repository root, because the relay bundles two workspace packages:
#
#   docker build -f infra/vps-relay/Dockerfile -t t3-vps-relay .
#
# Add --target relay-quic to include the optional QUIC sidecar. That target compiles Rust, which
# needs about 2 GB of memory; the default target does not.
#
# The pack step bundles every dependency into one JavaScript file, so the
# runtime image carries no node_modules at all.

# Pinned to the repo's engines.node and packageManager versions. The digest is the
# multi-architecture index for node:26.13.1-alpine3.24, so a retagged release cannot change the build.
FROM node:26.13.1-alpine3.24@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS build
RUN npm install --global pnpm@12.14.0
WORKDIR /t3code

# Manifests first: the dependency layer survives source-only edits. Only the
# packages in the relay's dependency closure are copied into this stage, so
# pnpm installs a small fraction of the monorepo. Install scripts stay off:
# every dependency here is pure JavaScript or ships prebuilt binaries.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .pnpmfile.cjs ./
COPY patches ./patches
COPY infra/vps-relay/package.json infra/vps-relay/
COPY packages/contracts/package.json packages/contracts/
COPY packages/shared/package.json packages/shared/
# The filter keeps the root package's tooling devDependencies (tsgo, knip,
# lint configs) out of this stage; the lockfile still pins every resolved bit.
RUN pnpm install --frozen-lockfile --ignore-scripts --filter "@t3tools/vps-relay..."

COPY tsconfig.base.json tsconfig.effect.json ./
COPY infra/vps-relay ./infra/vps-relay
COPY packages/contracts ./packages/contracts
COPY packages/shared ./packages/shared
RUN pnpm --filter @t3tools/vps-relay build

# The QUIC sidecar. Only the relay-quic target needs it, so a plain build never compiles Rust.
# Alpine runs musl, so the binary is built here against musl
# rather than copied from a glibc build. The digest pins the multi-architecture
# index for rust:1-alpine3.24, like the Node image above.
FROM rust:1-alpine3.24@sha256:18f976945a72e7862f00f6aa3b3c96e4abb0db4316dbb098498b0eb1b936c915 AS quic
RUN apk add --no-cache build-base
WORKDIR /src
COPY native/relay-quic ./native/relay-quic
RUN cargo build --locked --release --manifest-path native/relay-quic/Cargo.toml

# The runtime both images share: Node and the relay bundle.
# node:sqlite is part of Node itself and ws runs without its optional native
# accelerators, so the runtime needs nothing beyond Node and the bundle.
FROM node:26.13.1-alpine3.24@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS base
LABEL org.opencontainers.image.title="t3-vps-relay" \
      org.opencontainers.image.description="Self-hosted SNI relay for Snow Code hosts" \
      org.opencontainers.image.source="https://github.com/Snowyyyyyy1/snow-code"
COPY --from=build /t3code/infra/vps-relay/dist/vps-relay.mjs /app/vps-relay.mjs
# Fresh named volumes copy this ownership, so the unprivileged user can write
# hooks.sqlite. Bind mounts need the same ownership on the host directory.
RUN mkdir -p /var/lib/vps-relay && chown node:node /var/lib/vps-relay
USER node
EXPOSE 443/tcp
# Usage: pass the config path, or `secret <host-name>` to mint a host secret.
ENTRYPOINT ["node", "/app/vps-relay.mjs"]
CMD ["/etc/vps-relay/config.json"]

# The optional QUIC link from hosts: --target relay-quic. The relay opens it only when its config
# sets "quic" and the host's UDP port is published.
FROM base AS relay-quic
COPY --from=quic /src/native/relay-quic/target/release/snw-relay-quic /app/snw-relay-quic
COPY native/relay-quic/THIRD-PARTY-NOTICES.txt /app/snw-relay-quic.NOTICES.txt
EXPOSE 443/udp

# Last stage, so a build without --target stays the TCP-only relay.
FROM base AS relay
